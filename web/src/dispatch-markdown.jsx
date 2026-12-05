import React, { useId, useMemo, useState } from "react";
import { defaultComponents, defaultRehypePlugins, Streamdown } from "streamdown";

const rehypePlugins = [
  defaultRehypePlugins.sanitize,
  defaultRehypePlugins.undoubleClobberPrefix,
  defaultRehypePlugins.harden,
];

const footnoteId = /^user-content-(?:fn(?:ref)?-|footnote-label$)/u;

function isFootnoteLink(properties) {
  return (properties.dataFootnoteRef != null || properties.dataFootnoteBackref != null) &&
    properties.href?.startsWith("#");
}

function scopeFootnotes(prefix) {
  return function visit(node) {
    const properties = node.properties;
    if (properties) {
      if (typeof properties.id === "string" && footnoteId.test(properties.id)) {
        properties.id = prefix + properties.id;
        if (node.tagName === "li") properties.tabIndex = -1;
      }
      if (isFootnoteLink(properties)) {
        properties.href = `#${prefix}${properties.href.slice(1)}`;
        if (properties.dataFootnoteRef != null && Array.isArray(properties.ariaDescribedBy)) {
          properties.ariaDescribedBy = properties.ariaDescribedBy.map(id => prefix + id);
        }
      }
    }
    for (const child of node.children ?? []) visit(child);
  };
}

function MarkdownLink({ node, href, target, rel, ...props }) {
  if (!node || !isFootnoteLink(node.properties)) {
    return <defaultComponents.a node={node} href={href} target={target} rel={rel} {...props} />;
  }
  return <a {...props} href={href} onClick={event => {
    // Workstation URL fragments identify assignments and results. Keep footnote navigation local.
    event.preventDefault();
    const destination = document.getElementById(href.slice(1));
    destination?.focus({ preventScroll: true });
    destination?.scrollIntoView({ block: "nearest" });
  }} />;
}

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
  a: MarkdownLink,
  img: ({ src, alt, title }) => src
    ? <LoadableImage key={src} src={src} alt={alt ?? ""} title={title} />
    : alt ?? null,
};

export default function DispatchMarkdown({ text, streaming }) {
  const id = useId();
  const plugins = useMemo(() => [...rehypePlugins, [scopeFootnotes, `markdown-${id}-`]], [id]);
  return <Streamdown mode={streaming ? "streaming" : "static"} isAnimating={streaming}
    components={components} rehypePlugins={plugins} skipHtml>{text}</Streamdown>;
}
