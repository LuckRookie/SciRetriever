import { useEffect, useRef, useState } from "react";
import { Button, ErrorNotice } from "../../components/index.js";
import { download } from "../../data/download.js";
import { readFile } from "../../data/writing.js";
import { errorMessage } from "../../strings.js";
import { PdfPane } from "./OutputPane.js";
import type { DocFile } from "./session.js";

const PICTURES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
};
export function AssetPane({
  manuscriptId,
  file,
}: {
  manuscriptId: string;
  file: DocFile;
}) {
  return (
    <AssetView
      name={file.id}
      path={file.path}
      load={(signal) => readFile(manuscriptId, file.id, signal)}
    />
  );
}

/** A figure or another file that is not text: shown when the browser can. */
export function AssetView({
  name,
  path,
  load,
}: {
  /** Tells its content from any other. */
  name: string;
  path: string;
  load: (signal: AbortSignal) => Promise<ArrayBuffer>;
}) {
  const latest = useRef(load);
  latest.current = load;
  const extension = /[^.]*$/u.exec(path)![0].toLowerCase(),
    type = PICTURES[extension];
  const [url, setUrl] = useState<string | null>(null),
    [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    if (!type) return;
    const controller = new AbortController();
    let made: string | null = null;
    latest
      .current(controller.signal)
      .then((bytes) => {
        made = URL.createObjectURL(new Blob([bytes], { type }));
        setUrl(made);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setFailure(errorMessage(error));
      });
    return () => {
      controller.abort();
      if (made) URL.revokeObjectURL(made);
    };
  }, [name, type]);
  if (extension === "pdf")
    return <PdfPane name={name} load={load} memory={null} />;
  if (failure) return <ErrorNotice message={failure} />;
  if (type)
    return (
      <div className="writing-picture">
        {url ? <img src={url} alt={path} /> : null}
      </div>
    );
  return (
    <div className="writing-note">
      <p>这种文件不能在这里查看。</p>
      <Button
        onPress={() =>
          load(new AbortController().signal).then((bytes) =>
            download(new Blob([bytes]), path.slice(path.lastIndexOf("/") + 1)),
          )
        }
      >
        下载
      </Button>
    </div>
  );
}
