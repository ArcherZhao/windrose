import React, { useState } from "react";
import { defaultRehypePlugins, Streamdown } from "streamdown";

const rehypePlugins = [
  defaultRehypePlugins.sanitize,
  defaultRehypePlugins.undoubleClobberPrefix,
  defaultRehypePlugins.harden,
];

function LoadableImage({ src, alt, title }) {
  const [showImage, setShowImage] = useState(false);
  if (showImage) return <img className="message-image" src={src} alt={alt} title={title} referrerPolicy="no-referrer" />;
  return <button className="message-image-placeholder" type="button" onClick={event => {
    event.preventDefault();
    event.stopPropagation();
    setShowImage(true);
  }}>
    {alt ? `加载图片：${alt}` : "加载图片"}
  </button>;
}

const components = {
  img: ({ src, alt, title }) => src
    ? <LoadableImage key={src} src={src} alt={alt ?? ""} title={title} />
    : alt ?? null,
};

export default function DispatchMarkdown({ text, streaming }) {
  return <Streamdown mode={streaming ? "streaming" : "static"} isAnimating={streaming}
    components={components} rehypePlugins={rehypePlugins} skipHtml>{text}</Streamdown>;
}
