// Cheerio's selector engine still looks up node type checks on domutils.
// Keep these re-exports local to the development tools until it supports v4.
export * from 'domutils-current';
export { hasChildren, isCDATA, isComment, isDocument, isTag, isText } from 'domhandler';
