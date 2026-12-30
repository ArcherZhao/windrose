import React, { createContext, useContext, useId, useMemo, useState } from "react";
import { Block, defaultComponents, defaultRehypePlugins, parseMarkdownIntoBlocks, Streamdown } from "streamdown";

import { documentAnchors } from "./document-links.js";
import { diagramPlugins } from "./mermaid-block.jsx";
import { markReadingBlocks } from "./reading-position.js";

const rehypePlugins = [
  defaultRehypePlugins.sanitize,
  defaultRehypePlugins.undoubleClobberPrefix,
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

const OpenDocument = createContext(null);

function DocumentLink({ link, children }) {
  const open = useContext(OpenDocument);
  if (link.unavailable !== undefined) return <span className="document-link-unavailable" title={`不能在这里打开：${link.unavailable}`}>{children}</span>;
  return <a href="#" title={link.path ?? undefined} onClick={event => {
    // The page's own click handler and hash describe the conversation.
    event.preventDefault();
    event.stopPropagation();
    open(link);
  }}>{children}</a>;
}

function MarkdownLink({ node, href, target, rel, ...props }) {
  const documentLink = node?.properties.dataDocumentLink;
  if (documentLink) return <DocumentLink link={JSON.parse(documentLink)}>{props.children}</DocumentLink>;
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

const translations = {
  copyCode: "复制代码", copied: "已复制", downloadFile: "下载文件",
  copyTable: "复制表格", copyTableAsMarkdown: "复制为 Markdown", copyTableAsCsv: "复制为 CSV", copyTableAsTsv: "复制为 TSV",
  downloadTable: "下载表格", downloadTableAsCsv: "下载为 CSV", downloadTableAsMarkdown: "下载为 Markdown",
  viewFullscreen: "全屏查看", exitFullscreen: "退出全屏", close: "关闭",
  openExternalLink: "打开外部链接？", externalLinkWarning: "即将访问外部网站。", copyLink: "复制链接", openLink: "打开链接",
};

const SourceBlocks = createContext(null);

// Streaming Streamdown parses blocks independently and may append repaired
// syntax. Keep each block's original source offset. Annotate only a block
// whose prefix still matches the original input.
function ReadingBlock({ rehypePlugins: plugins, index, content, ...props }) {
  const source = useContext(SourceBlocks)?.[index];
  const offset = source?.offset;
  const limit = source && content.startsWith(source.text) ? source.text.length
    : source?.text.startsWith(content) ? content.length : undefined;
  const lineEndings = source?.lineEndings;
  const mapped = useMemo(() => limit !== undefined
    ? [...plugins, [markReadingBlocks, offset, limit, lineEndings], defaultRehypePlugins.harden]
    : [...plugins, defaultRehypePlugins.harden], [offset, limit, lineEndings, plugins]);
  return <Block {...props} content={content} index={index} rehypePlugins={mapped}/>;
}

/** `project` turns project links into reader links: { prefix, from, onOpen }. */
export default function DispatchMarkdown({ text, streaming, project }) {
  const id = useId();
  const { prefix, from, onOpen } = project ?? {};
  const plugins = useMemo(() => [...rehypePlugins, [scopeFootnotes, `markdown-${id}-`],
    ...(prefix ? [[documentAnchors, { prefix, from }]] : []),
    ...(streaming ? [] : [markReadingBlocks, defaultRehypePlugins.harden])], [id, streaming, prefix, from]);
  const sourceBlocks = useMemo(() => {
    if (!streaming) return null;
    const blocks = parseMarkdownIntoBlocks(text);
    const normalized = text.replace(/\r\n|\r/g, "\n");
    if (blocks.join("") !== normalized) return null;
    const lineEndings = text.includes("\r\n") ? Array.from(text.matchAll(/\r\n/g), match => match.index) : null;
    let offset = 0;
    return blocks.map(text => {
      const block = { text, offset, lineEndings };
      offset += text.length;
      return block;
    });
  }, [text, streaming]);
  return <OpenDocument.Provider value={onOpen}><SourceBlocks.Provider value={sourceBlocks}>
    <Streamdown plugins={diagramPlugins} mode={streaming ? "streaming" : "static"} isAnimating={streaming}
      BlockComponent={ReadingBlock} components={components} rehypePlugins={plugins} translations={translations} skipHtml>{text}</Streamdown>
  </SourceBlocks.Provider></OpenDocument.Provider>;
}
