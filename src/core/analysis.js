import { htmlToText } from "html-to-text";
import { PROMPT_BASE, contextCharLimit } from './config.js';

const DEFAULT_HTML_INPUT_LIMIT = 1 << 24; // html-to-text's default, before markup is removed
const CELL_BOUNDARY = '\u001f';
// The single-message window can request a summary before translation.
// Keep readable labels and alt text, not image sources or embedded files.
const messageLinks = [
  { selector: 'img', options: { pathRewrite: () => '' } },
  { selector: 'a', options: {
    hideLinkHrefIfSameAsText: true,
    pathRewrite: href => /^https?:\/\//i.test(href.trim()) ? href.trim() : ''
  } }
];

// Tables used for layout can have large spans. Use plain row and cell
// boundaries instead of trying to reconstruct an HTML grid or its styles.
function translationText(html) {
  return htmlToText(html, {
    wordwrap: false,
    // The default HTML input limit can cut off the last paragraph before
    // the readable text is even split into translation requests.
    limits: { maxInputLength: html.length },
    formatters: {
      row(node, walk, builder) {
        builder.openBlock({ leadingLineBreaks: 1 });
        builder.addInline(CELL_BOUNDARY);
        walk(node.children, builder);
        builder.addInline(CELL_BOUNDARY);
        // A cell may contain paragraph tags. Trim their outer line breaks
        // before joining cells; keep paragraph breaks inside the cell.
        builder.closeBlock({
          trailingLineBreaks: 1,
          blockTransform: row => row.split(CELL_BOUNDARY).slice(1, -1).map(cell => cell.trim()).join(' | ')
        });
      },
      cell(node, walk, builder) {
        let previous = node.prev;
        while (previous && previous.type !== 'tag') previous = previous.prev;
        if (previous) builder.addInline(node.parent?.name === 'tr' ? CELL_BOUNDARY : ' | ');
        walk(node.children, builder);
      }
    },
    selectors: [
      { selector: 'table', format: 'block' },
      { selector: 'tr', format: 'row' },
      { selector: 'td', format: 'cell' },
      { selector: 'th', format: 'cell' },
      ...messageLinks
    ]
  });
}

export function findEmailParts(parts, { singleMessage = false } = {}) {
  let textBody = '';
  let htmlBody = '';
  const attachments = [];

  function recurse(part) {
    // Thunderbird sets name (possibly empty) on attachment parts. Stop
    // before recursing so an attached message cannot become the reply body.
    if (part.isAttachment || typeof part.name === 'string') {
      attachments.push({ name: part.name, mimeType: part.contentType, size: part.size });
      return;
    }
    if (part.parts) {
      part.parts.forEach(recurse);
      return;
    }
    if (part.contentType === 'text/plain' && part.body) {
      textBody = textBody ? `${textBody}\n${part.body}` : part.body;
    } else if (part.contentType === 'text/html' && part.body) {
      htmlBody = htmlBody ? `${htmlBody}\n${part.body}` : part.body;
    }
  }

  parts.forEach(recurse);

  let finalBody = textBody;
  if (htmlBody) {
    finalBody = htmlToText(htmlBody, { wordwrap: 130, ...(singleMessage && { selectors: messageLinks }) });
  }

  const message = { body: finalBody, attachments };
  // Avoid parsing large HTML twice when the user only wants a summary.
  // Keep the same snapshot even if the message is moved in the meantime.
  if (singleMessage && (finalBody.trim() || htmlBody.length > DEFAULT_HTML_INPUT_LIMIT)) {
    message.readTranslation = () => htmlBody ? translationText(htmlBody) : textBody;
  }
  return message;
}

export function buildPrompt(structuredData, customTags, provider) {
  const customInstructions = customTags.map(tag => `- ${tag.key}: (boolean) ${tag.prompt}`).join('\n');
  const charLimit = contextCharLimit(provider);

  // Substitute only the template. Custom tag prompts are user text and may
  // legitimately contain "{body}" or "{attachments}" — they must never be
  // expanded (which would duplicate the body and blow the budget).
  const assemble = (headers, attachments, body) => `${PROMPT_BASE
    .replace(/\{(headers|body|attachments)\}/g, (m, key) => (
      key === 'headers' ? headers : key === 'body' ? body : attachments
    ))}
${customInstructions}`;

  const originalBody = structuredData.body;
  let headers = JSON.stringify(structuredData.headers, null, 2);
  let attachments = JSON.stringify(structuredData.attachments, null, 2);
  // Refill the body against the CURRENT frame after every shrink: dropping the
  // attachment list or reducing headers frees space that the message body
  // should get back.
  const fitBody = () => {
    const room = Math.max(0, charLimit - assemble(headers, attachments, '').length);
    return originalBody.substring(0, room);
  };

  let emailBody = originalBody;
  let prompt = assemble(headers, attachments, emailBody);
  if (prompt.length > charLimit) {
    emailBody = fitBody();
    console.warn(`Email Assistant: Prompt exceeds ${charLimit} chars — truncating body to ${emailBody.length}.`);
    prompt = assemble(headers, attachments, emailBody);
  }
  if (prompt.length > charLimit) {
    console.warn('Email Assistant: Prompt too long — dropping attachment list.');
    attachments = '[]';
    emailBody = fitBody();
    prompt = assemble(headers, attachments, emailBody);
  }
  if (prompt.length > charLimit) {
    console.warn('Email Assistant: Prompt too long — reducing headers to the essentials.');
    const essential = {};
    for (const key of ['subject', 'from', 'to', 'date']) {
      if (structuredData.headers[key]) essential[key] = structuredData.headers[key];
    }
    headers = JSON.stringify(essential, null, 2);
    emailBody = fitBody();
    prompt = assemble(headers, attachments, emailBody);
  }
  if (prompt.length > charLimit) {
    // Last resort: trim the headers JSON too, but reserve part of the budget
    // for the message body — a prompt without any email text is useless.
    const bodyReserve = Math.min(4000, Math.floor(charLimit * 0.25));
    const room = Math.max(0, charLimit - assemble('', attachments, '').length - bodyReserve);
    headers = headers.substring(0, room);
    emailBody = fitBody();
    prompt = assemble(headers, attachments, emailBody);
  }
  if (prompt.length > charLimit) {
    console.error('Email Assistant: Instructions alone exceed the context budget; sending over-limit prompt.');
  }

  return prompt;
}
