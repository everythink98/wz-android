export function nodeSeekSearchRejectionHtml(message: string) {
  return `<section id="nsk-frame"><div id="nsk-body" class="nsk-container"><div id="nsk-body-left">
    <div style="min-height:300px;display:flex;align-items:center;justify-content:center;font-size:2rem;"><div style="line-height: 1.25;">
        ${message}
    </div></div>
    <div id="nsk-body-left-block"></div>
  </div></div></section>`;
}
