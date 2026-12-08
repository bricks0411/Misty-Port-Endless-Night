/**
 * 右侧「现场记录」面板：人物卡 + 叙述 + 决策 + 可执行选项。
 *
 * 数据来源（全部是会话的插件数据/消息，不需要改预构建前端）：
 *   - 叙述：GET /api/sessions/:id/messages 的最后一条 assistant 正文
 *   - 分段说话人：scene-stage/dialogue.current.paragraphSpeakers
 *   - 决策与选项：guide/message（recap / decision / promptNT*）
 *   - 在场人物：scene-stage/active-cast.current.speakers
 *
 * 交互：点选项 = 发送该句行动（与点快捷按钮等价）。
 */

const SPEAKER_LABELS = { zh: "说", en: "says" };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function labelOf(label) {
  if (!label) return "";
  if (typeof label === "string") return label;
  return label.zh || label.en || "";
}

function splitParagraphs(text) {
  return String(text ?? "")
    .split(/\n{1,}/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function createStoryPanel({ host, onChoose }) {
  const root = el("section", "wg-story");
  root.hidden = true;
  const head = el("header", "wg-story-head");
  const kicker = el("span", "wg-story-kicker", "现场记录");
  const title = el("h2", "wg-story-title", "");
  head.append(kicker, title);

  const cast = el("div", "wg-cast");
  const seal = el("div", "wg-cast-seal", "");
  const castMeta = el("div", "wg-cast-meta");
  const castName = el("strong", "wg-cast-name", "");
  const castRole = el("span", "wg-cast-role", "");
  castMeta.append(castName, castRole);
  const castDesc = el("p", "wg-cast-desc", "");
  const castHead = el("div", "wg-cast-head");
  castHead.append(seal, castMeta);
  cast.append(castHead, castDesc);

  // 叙述区可滚动，输入条固定在面板底部
  const scroll = el("div", "wg-story-scroll");
  const body = el("div", "wg-story-body");
  const quote = el("blockquote", "wg-story-quote", "");
  const choices = el("ol", "wg-story-choices");
  const empty = el("p", "wg-story-empty", "这一回合还没有可读的记录。");
  scroll.append(body, quote, choices, empty);

  const foot = el("footer", "wg-story-foot");
  const rule = el("span", "wg-story-rule", "");
  const footText = el("p", "wg-story-foot-text", "Esc 菜单 · Tab 目标 · 点击选项直接发送");
  foot.append(rule, footText);

  // 玩家自己的输入条：应用自带的 textarea 被隐藏，但它仍在 DOM 里，
  // onChoose 会通过 submitAction() 把这句话写进去并点发送。
  const composer = el("form", "wg-composer");
  const composerInput = el("textarea", "wg-composer-input");
  composerInput.rows = 2;
  composerInput.placeholder = "写下你要做的事，例如「把旧船票递给她」…";
  composerInput.setAttribute("aria-label", "输入行动");
  const composerSend = el("button", "wg-composer-send", "发送");
  composerSend.type = "submit";
  composer.append(composerInput, composerSend);
  composer.addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = composerInput.value.trim();
    if (!text) return;
    composerSend.disabled = true;
    try {
      const ok = await onChoose(text);
      if (ok !== false) composerInput.value = "";
    } finally {
      composerSend.disabled = false;
    }
  });
  composerInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      composer.requestSubmit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      composerInput.value = "";
    }
  });

  root.append(head, cast, scroll, foot, composer);
  host.append(root);

  let lastGuideTurn = "";
  let lastSignature = "";

  function renderCast(speakers) {
    const first = Array.isArray(speakers) ? speakers.find((s) => s && s.name) : null;
    if (!first) {
      cast.hidden = true;
      return;
    }
    const occupation =
      (first.fields && typeof first.fields.occupation === "string" && first.fields.occupation) ||
      (first.type === "npc" ? "在场人物" : "现场");
    seal.textContent = first.name.slice(0, 1);
    castName.textContent = first.name;
    castRole.textContent = occupation;
    castDesc.textContent =
      typeof first.description === "string" && first.description.trim()
        ? first.description.trim()
        : "";
    cast.hidden = false;
  }

  function renderParagraphs(narrative, speakers) {
    body.replaceChildren();
    const paragraphs = splitParagraphs(narrative);
    if (paragraphs.length === 0) return;
    const speakerFor = (index) => {
      const list = Array.isArray(speakers) ? speakers : [];
      const entry = list[index];
      // scene-stage/dialogue 里每段是 null 或 { characterId, displayName }
      if (entry && typeof entry === "object") {
        const name = entry.displayName ?? entry.name;
        return typeof name === "string" ? name.trim() : "";
      }
      return typeof entry === "string" ? entry.trim() : "";
    };
    paragraphs.forEach((text, index) => {
      const wrapper = el("p", "wg-story-line");
      const speaker = speakerFor(index);
      if (speaker) {
        const tag = el("span", "wg-story-speaker", speaker);
        wrapper.append(tag);
      }
      wrapper.append(document.createTextNode(text));
      body.append(wrapper);
    });
  }

  function renderChoices(prompts) {
    choices.replaceChildren();
    for (const prompt of prompts) {
      const text = typeof prompt?.text === "string" ? prompt.text.trim() : "";
      if (!text) continue;
      const item = el("li", "wg-story-choice");
      const button = el("button", "wg-choice");
      button.type = "button";
      button.append(el("span", "wg-choice-mark", "◆"));
      const label = labelOf(prompt.label);
      if (label) button.append(el("span", "wg-choice-label", label));
      button.append(el("span", "wg-choice-text", text));
      button.addEventListener("click", () => onChoose(text));
      item.append(button);
      choices.append(item);
    }
  }

  /**
   * @param {{
   *   scene?: string,
   *   narrative?: string,
   *   speakers?: string[],
   *   cast?: ReadonlyArray<unknown>,
   *   guide?: Record<string, unknown> | null,
   * }} data
   */
  function update(data) {
    const guide = data?.guide ?? null;
    // 轮询每 1.8s 一次：数据没变就不重建 DOM，避免打断悬停/键盘焦点与滚动位置。
    const signature = JSON.stringify({
      scene: data?.scene ?? "",
      narrative: data?.narrative ?? "",
      speakers: data?.speakers ?? [],
      cast: (data?.cast ?? []).map((row) => row?.id ?? row?.name ?? ""),
      guide: guide
        ? [
            guide.__turnId ?? "",
            guide.recap ?? "",
            guide.decision ?? "",
            ...Array.from({ length: 6 }, (_, index) => guide[`prompt${index + 1}Text`] ?? ""),
          ]
        : null,
    });
    if (signature === lastSignature) return;
    lastSignature = signature;
    const guideTurn = typeof guide?.__turnId === "string" ? guide.__turnId : "";
    const prompts = [];
    for (let index = 1; index <= 6; index += 1) {
      const text = guide?.[`prompt${index}Text`];
      if (typeof text === "string" && text.trim()) {
        prompts.push({
          text,
          label: guide?.[`prompt${index}Label`],
          icon: guide?.[`prompt${index}Icon`],
          color: guide?.[`prompt${index}Color`],
        });
      }
    }
    const narrative =
      typeof data?.narrative === "string" && data.narrative.trim()
        ? data.narrative
        : typeof guide?.recap === "string"
          ? guide.recap
          : "";
    const hasAnything =
      Boolean(narrative.trim()) || prompts.length > 0 || Boolean(data?.cast?.length);
    root.hidden = !hasAnything;
    if (!hasAnything) return;

    const sceneName = typeof data?.scene === "string" ? data.scene : "";
    title.textContent = sceneName || "现场";
    renderCast(data?.cast);
    renderParagraphs(narrative, data?.speakers);

    const decision = typeof guide?.decision === "string" ? guide.decision.trim() : "";
    quote.textContent = decision ? `“${decision}”` : "";
    quote.hidden = !decision;
    renderChoices(prompts);
    choices.hidden = prompts.length === 0;
    empty.hidden = hasAnything;
    if (guideTurn) lastGuideTurn = guideTurn;
  }

  function destroy() {
    root.remove();
  }

  return { root, update, destroy, get turn() { return lastGuideTurn; } };
}
