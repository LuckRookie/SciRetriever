import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MupdfRuntime } from "./mupdf.js";

/**
 * Page text with characters MuPDF cannot name (U+FFFD) given back, for scripts
 * run by `runMupdfScript`; the script declares `restorePasses`. Simple fonts
 * whose /Differences glyph names are a letter or two and the character code
 * (C68, G3A) get the character. MuPDF marks an unnamed character with flag 128
 * and gives its CID, which is the character code for a simple font. Its
 * inserted word spaces carry the same flag, so a pass without inserted spaces
 * tells them apart by origin.
 */
export const GLYPH_RESTORE_HELPERS = String.raw`
var cp1252={128:8364,130:8218,131:402,132:8222,133:8230,134:8224,135:8225,136:710,137:8240,138:352,139:8249,140:338,142:381,145:8216,146:8217,147:8220,148:8221,149:8226,150:8211,151:8212,152:732,153:8482,154:353,155:8250,156:339,158:382,159:376};
function glyphChar(name){if(!name)return null;name=name.replace(/[._].*$/,'');var m=/^[A-Za-z]{1,2}([0-9]{2,3})$/.exec(name),v=m?parseInt(m[1],10):null;
  if(v===null){m=/^[A-Za-z]{1,2}([0-9A-Fa-f]{2})$/.exec(name);v=m?parseInt(m[1],16):null;}
  if(v===null||v<32||v>255)return null;return String.fromCharCode(cp1252[v]||v);}
function differences(page){var names={};
  function collect(res,depth){if(!res||depth>3)return;var fonts=res.get('Font');
    if(fonts&&fonts.isDictionary())fonts.forEach(function(f){if(!f.isDictionary())return;var e=f.get('Encoding');if(!e||!e.isDictionary())return;var d=e.get('Differences');if(!d||!d.isArray())return;
      var base=String(f.get('BaseFont')).replace(/^\//,''),map=names[base]||{},code=0;
      for(var i=0;i<d.length;i++){var v=d.get(i);if(v.isNumber())code=v.valueOf();else if(v.isName()){map[code]=String(v).replace(/^\//,'');code++;}}names[base]=map;});
    var xo=res.get('XObject');if(xo&&xo.isDictionary())xo.forEach(function(x){if(x.isStream()&&String(x.get('Subtype'))==='/Form')collect(x.get('Resources'),depth+1);});}
  collect(page.getObject().get('Resources'),0);return names;}
function restorePage(page){var names=differences(page),A=[],B=[];
  page.toStructuredText('use-cid-for-unknown-unicode,preserve-whitespace,inhibit-spaces').walk({onChar:function(c,o){A.push([c.charCodeAt(0),o[0],o[1]]);}});
  page.toStructuredText('use-cid-for-unknown-unicode,preserve-whitespace').walk({beginTextBlock:function(){B.push(1);},beginLine:function(bbox,wmode,dir){B.push([2,bbox,wmode?1:0,dir&&dir.length===2?[dir[0],dir[1]]:undefined]);},onChar:function(c,o,font,size,q,argb,flags){B.push([c,o[0],o[1],flags&128,font.getName(),size]);},endLine:function(){B.push(3);}});
  restorePasses+=2;
  function same(a,b){return a&&b&&typeof b==='object'&&b.length===6&&a[0]===b[0].charCodeAt(0)&&Math.abs(a[1]-b[1])<0.01&&Math.abs(a[2]-b[2])<0.01;}
  var text='',out=[],line=null,block=0,ai=0,restored=0;
  for(var j=0;j<B.length;j++){var b=B[j];
    if(b===1){block++;continue;}
    if(b===3){if(text.length<40000)text+='\n';if(line&&out.length<2000)out.push(line);line=null;continue;}
    if(b.length===4){line={text:'',font_size:0,bbox:b[1],block:block,wmode:b[2],dir:b[3]};continue;}
    var c=b[0];
    if(c===' '&&(!same(A[ai],b)||same(A[ai],B[j+1])))c=' ';
    else{if(!same(A[ai],b)){for(var k=1;k<=5&&ai+k<A.length;k++)if(same(A[ai+k],b)){ai+=k;break;}}ai++;
      if(b[3]){var map=names[b[4]],r=map?glyphChar(map[c.charCodeAt(0)]):null;if(r){c=r;restored++;}else c='\uFFFD';}
      else{var u=c.charCodeAt(0);if(u===9||u===160||u===5760||u===6158||(u>=8192&&u<=8202)||u===8239||u===8287||u===12288)c=' ';}}
    if(text.length<40000)text+=c;
    if(line&&line.text.length<1000){line.text+=c;line.font_size=Math.max(line.font_size,b[5]);}}
  return {text:text,lines:out,restored:restored};}`;

/**
 * MuPDF ran on the PDF and failed, or went beyond a limit. Any other error is
 * none of the PDF's: there was no room for the script, or no process.
 */
export class MupdfGaveUp extends Error {}
/** `prlimit` or `nice` found no program to run. */
const NOT_RUN = [126, 127];

/**
 * Runs one `mutool run` script on an open PDF and returns its JSON. Only the
 * read-only descriptor reaches MuPDF, as the script's first argument; `args`
 * follow. The child has bounded CPU, memory and output, and dies with `signal`.
 * The caller runs it within a `mupdfTurn`; in the background it gives way to
 * whatever else the machine has to do.
 */
export async function runMupdfScript(
  runtime: MupdfRuntime,
  script: string,
  args: readonly string[],
  descriptor: number,
  signal: AbortSignal,
  background = false,
): Promise<unknown> {
  const directory = await mkdtemp(join(tmpdir(), "sciretriever-pdf-script-"));
  try {
    const file = join(directory, "read.js");
    await writeFile(file, script, { mode: 0o600 });
    signal.throwIfAborted();
    return await new Promise<unknown>((resolve, reject) => {
      const child = spawn(
        "prlimit",
        [
          "--as=536870912",
          "--cpu=10",
          "--",
          ...(background ? ["nice", "-n", "15"] : []),
          runtime.executable,
          "run",
          file,
          "/proc/self/fd/3",
          ...args,
        ],
        {
          stdio: ["ignore", "pipe", "pipe", descriptor],
          env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
        },
      );
      const chunks: Buffer[] = [];
      let size = 0,
        failed = false,
        fault: Error | undefined;
      const abort = () => {
        failed = true;
        child.kill("SIGKILL");
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      child.stdout!.on("data", (part: Buffer) => {
        size += part.length;
        if (size > 768 * 1024) abort();
        else chunks.push(part);
      });
      child.stderr!.resume();
      child.once("error", (error) => {
        fault = error;
      });
      child.once("close", (code) => {
        signal.removeEventListener("abort", abort);
        if (NOT_RUN.includes(code ?? 0)) fault ??= new Error("not run");
        if (fault || failed || code !== 0) {
          reject(
            fault
              ? new Error("pdf-script-not-run", { cause: fault })
              : new MupdfGaveUp("pdf-script-failed"),
          );
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          reject(new MupdfGaveUp("pdf-script-output", { cause: error }));
        }
      });
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
