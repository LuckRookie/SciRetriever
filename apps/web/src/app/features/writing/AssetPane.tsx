import { useEffect, useState } from "react";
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
/** A figure or another file that is not text: shown when the browser can. */
export function AssetPane({
  manuscriptId,
  file,
}: {
  manuscriptId: string;
  file: DocFile;
}) {
  const extension = /[^.]*$/u.exec(file.path)![0].toLowerCase(),
    type = PICTURES[extension];
  const [url, setUrl] = useState<string | null>(null),
    [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    if (!type) return;
    const controller = new AbortController();
    let made: string | null = null;
    readFile(manuscriptId, file.id, controller.signal)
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
  }, [manuscriptId, file.id, type]);
  if (extension === "pdf")
    return (
      <PdfPane
        name={file.id}
        load={(signal) => readFile(manuscriptId, file.id, signal)}
        memory={null}
      />
    );
  if (failure) return <ErrorNotice message={failure} />;
  if (type)
    return (
      <div className="writing-picture">
        {url ? <img src={url} alt={file.path} /> : null}
      </div>
    );
  return (
    <div className="writing-note">
      <p>这种文件不能在这里查看。</p>
      <Button
        onPress={() =>
          readFile(manuscriptId, file.id).then((bytes) =>
            download(
              new Blob([bytes]),
              file.path.slice(file.path.lastIndexOf("/") + 1),
            ),
          )
        }
      >
        下载
      </Button>
    </div>
  );
}
