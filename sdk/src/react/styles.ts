// The styled chat's rules. Every colour, font and corner comes from the --ak-* properties that
// `themeVariables` sets on the chat, so a theme changes them without touching this sheet.
export const CHAT_CSS = `
.ak-chat {
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: 100%;
    background: var(--ak-color-surface);
    color: var(--ak-color-ink);
    font-family: var(--ak-font-body);
    font-size: var(--ak-font-size);
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
}
.ak-chat, .ak-chat *, .ak-chat *::before, .ak-chat *::after { box-sizing: border-box; }
.ak-chat :where(p, h3, ul, ol, pre) { margin: 0; }
.ak-chat :where(button, input, textarea) { font: inherit; color: inherit; }
.ak-chat :focus-visible { outline: 2px solid var(--ak-color-focus); outline-offset: 2px; }
.ak-chat-thread {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 20px 20px 8px;
    overscroll-behavior: contain;
}
.ak-chat-items { list-style: none; margin: 0; padding: 0; }
.ak-chat-row { display: flex; margin: 0 0 12px; }
.ak-chat-row[data-role="user"] { justify-content: flex-end; }
.ak-chat-bubble {
    max-width: min(78%, 560px);
    padding: 9px 13px;
    border-radius: var(--ak-radius-bubble);
    background: var(--ak-color-agent-bubble);
    color: var(--ak-color-on-agent-bubble);
    overflow-wrap: anywhere;
}
.ak-chat-row[data-role="user"] .ak-chat-bubble {
    background: var(--ak-color-person-bubble);
    color: var(--ak-color-on-person-bubble);
    white-space: pre-wrap;
}
.ak-chat-rich > * + * { margin-top: 8px; }
.ak-chat-rich p { white-space: pre-line; }
.ak-chat-rich ul, .ak-chat-rich ol { padding-left: 20px; }
.ak-chat-rich code {
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--ak-color-surface);
    font-family: var(--ak-font-mono);
    font-size: 0.88em;
}
.ak-chat-rich a { color: inherit; text-decoration: underline; }
.ak-chat-caret {
    display: inline-block;
    width: 7px;
    height: 1em;
    margin-left: 2px;
    border-radius: 2px;
    background: currentColor;
    vertical-align: -0.15em;
    opacity: 0.5;
}
.ak-chat-status, .ak-chat-note {
    margin: 0 0 12px 4px;
    font-size: 13px;
    color: var(--ak-color-muted);
}
.ak-chat-error, .ak-chat-problem {
    margin: 0 0 12px 4px;
    font-size: 13px;
    color: var(--ak-color-danger);
}
.ak-chat-widget { margin: 0 0 12px; max-width: min(92%, 560px); }
.ak-chat-text { white-space: pre-wrap; }
.ak-chat-card {
    padding: 14px 16px;
    border: 1px solid var(--ak-color-line);
    border-radius: var(--ak-radius-card);
    background: var(--ak-color-surface);
    box-shadow: var(--ak-shadow-card);
}
.ak-chat-card > * + * { margin-top: 10px; }
.ak-chat-card h3 {
    font-family: var(--ak-font-display);
    font-size: 1.05em;
    font-weight: 600;
}
.ak-chat-fields { display: grid; grid-template-columns: auto 1fr; gap: 4px 14px; margin: 0; }
.ak-chat-fields dt { color: var(--ak-color-muted); }
.ak-chat-fields dd { margin: 0; overflow-wrap: anywhere; }
.ak-chat-list { padding-left: 20px; }
.ak-chat-image { display: block; max-width: 100%; border-radius: calc(var(--ak-radius-card) * 0.6); }
.ak-chat-input-preview {
    padding: 8px 10px;
    border-radius: calc(var(--ak-radius-card) * 0.6);
    background: var(--ak-color-sunken);
    font-family: var(--ak-font-mono);
    font-size: 0.85em;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
}
.ak-chat-buttons { display: flex; flex-wrap: wrap; gap: 8px; }
.ak-chat-button {
    display: inline-flex;
    align-items: center;
    min-height: 36px;
    padding: 0 14px;
    border: 1px solid var(--ak-color-line-strong);
    border-radius: var(--ak-radius-control);
    background: var(--ak-color-surface);
    color: var(--ak-color-ink);
    font-weight: 500;
    text-decoration: none;
    cursor: pointer;
}
.ak-chat-button:hover:not(:disabled) { background: var(--ak-color-sunken); }
.ak-chat-button[data-primary] {
    border-color: var(--ak-color-accent);
    background: var(--ak-color-accent);
    color: var(--ak-color-on-accent);
}
.ak-chat-button[data-primary]:hover:not(:disabled) {
    border-color: var(--ak-color-accent-hover);
    background: var(--ak-color-accent-hover);
}
.ak-chat-button:disabled { opacity: 0.55; cursor: default; }
.ak-chat-answer { display: flex; gap: 8px; }
.ak-chat-answer input {
    flex: 1;
    min-width: 0;
    padding: 7px 10px;
    border: 1px solid var(--ak-color-line-strong);
    border-radius: var(--ak-radius-control);
    background: var(--ak-color-surface);
}
.ak-chat-composer {
    display: flex;
    align-items: flex-end;
    gap: 8px;
    padding: 12px 16px 16px;
    border-top: 1px solid var(--ak-color-line);
}
.ak-chat-composer textarea {
    flex: 1;
    min-height: 40px;
    max-height: 160px;
    padding: 9px 12px;
    border: 1px solid var(--ak-color-line-strong);
    border-radius: var(--ak-radius-control);
    background: var(--ak-color-surface);
    resize: none;
    field-sizing: content;
}
.ak-chat-composer button {
    height: 40px;
    padding: 0 16px;
    border: 0;
    border-radius: var(--ak-radius-control);
    background: var(--ak-color-accent);
    color: var(--ak-color-on-accent);
    font-weight: 600;
    cursor: pointer;
}
.ak-chat-composer button:disabled { opacity: 0.45; cursor: default; }
.ak-chat-sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
}
`;
