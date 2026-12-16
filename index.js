// 🗝 로제타 — translates AI replies line by line, keeps the original text untouched.
// The chat message (mes) is never changed; only message.extra.display_text is set,
// so the main AI keeps reading the original language.
(() => {
    'use strict';

    // Rename here only: settings key, card/chat storage key and DOM ids all come from ID.
    const ID = 'rosetta';
    const NAME = '🗝 로제타';

    const DEFAULTS = {
        enabled: true,
        when: 'auto',          // 'auto' | 'button'
        target: 'ko',
        profile: '',
        view: 1,               // 1..4, see VIEWS
        maxTokens: 4096,
        glossaryOn: true,
        styleOn: true,
        glossaryWhere: 'char', // 'char' | 'chat'
        styleWhere: 'char',
    };

    const LANGS = {
        ko: { label: '한국어', en: 'Korean' },
        en: { label: 'English (영어)', en: 'English' },
        ja: { label: '日本語 (일본어)', en: 'Japanese' },
        zh: { label: '中文 (중국어 간체)', en: 'Simplified Chinese' },
    };

    const VIEWS = [
        [1, '번역 + 원문 작게', '번역한 줄 아래에 원문을 작게 보여 줘요.'],
        [2, '번역만', '줄을 누르면 그 줄의 원문이 보여요.'],
        [3, '번역만 (버튼으로 전환)', '메시지 버튼으로 원문 전체와 바꿔 봐요.'],
        [4, '대사만 원문', '"따옴표" 속 대사는 원문, 나머지는 번역이에요.'],
        [5, '대사 나란히', '번역 대사 바로 옆에 원문 대사를 작게 붙여요.'],
    ];
    const TAP_VIEWS = [2, 4, 5];

    const BATCH_LINES = 40;
    const BATCH_CHARS = 4000;
    const TH_RENDER_EVENT = 'TH_REQUEST_RENDER_MESSAGE'; // Tavern Helper: re-render HTML cards of one message

    const ctx = () => SillyTavern.getContext();
    const busy = new Set();      // message ids being translated
    const flipped = new Set();   // message ids showing the original (per chat, in memory)

    // ---------- settings ----------
    function settings() {
        const es = ctx().extensionSettings;
        if (!es[ID] || typeof es[ID] !== 'object') es[ID] = {};
        const s = es[ID];
        for (const [k, v] of Object.entries(DEFAULTS)) if (s[k] === undefined) s[k] = v;
        return s;
    }
    const saveSettings = () => ctx().saveSettingsDebounced();

    // ---------- small helpers ----------
    function hash(str) {
        // FNV-1a 32-bit
        let h = 0x811c9dc5;
        for (let i = 0; i < str.length; i++) {
            h ^= str.charCodeAt(i);
            h = Math.imul(h, 0x01000193);
        }
        return (h >>> 0).toString(36);
    }

    function count(s, re) {
        const m = s.match(re);
        return m ? m.length : 0;
    }

    // true when the text has nothing to translate or is already in the target language
    function isAlreadyTarget(text, target) {
        const letters = text.replace(/[\s\d\p{P}\p{S}]/gu, '');
        if (!letters) return true;
        const n = letters.length;
        const hangul = count(letters, /[가-힣ㄱ-ㆎ]/g);
        const kana = count(letters, /[぀-ヿ]/g);
        const han = count(letters, /[一-鿿]/g);
        const latin = count(letters, /[A-Za-zÀ-ɏ]/g);
        switch (target) {
            case 'ko': return hangul / n > 0.5;
            case 'ja': return kana / n > 0.15 && hangul === 0;
            case 'zh': return han / n > 0.5 && kana === 0 && hangul === 0;
            case 'en': return latin / n > 0.85;
            default: return false;
        }
    }

    const RAW_BLOCK_OPEN = /<(style|script|pre|textarea)\b/i;
    const PREFIX_RE = /^(\s*(?:(?:#{1,6}|>|[-+]|\d+[.)])\s+|\*\s+)*)/;

    /**
     * Splits a message into lines. kind 'tr' = translate, 'keep' = show as is
     * (blank lines, ``` code blocks, HTML lines, <style>/<script> blocks, lines already in the target language).
     */
    function parseLines(mes, target) {
        const out = [];
        let fence = null;      // ``` or ~~~ while inside a code block
        let rawBlock = null;   // tag name while inside <style>…</style> etc.
        for (const raw of String(mes ?? '').split('\n')) {
            const t = raw.trim();
            const fenceMark = t.match(/^(```|~~~)/);
            if (fence) {
                if (fenceMark && t.startsWith(fence)) fence = null;
                out.push({ raw, kind: 'keep' });
                continue;
            }
            if (fenceMark) {
                fence = fenceMark[1];
                out.push({ raw, kind: 'keep' });
                continue;
            }
            if (rawBlock) {
                if (new RegExp(`</${rawBlock}\\s*>`, 'i').test(t)) rawBlock = null;
                out.push({ raw, kind: 'keep' });
                continue;
            }
            const open = t.match(RAW_BLOCK_OPEN);
            if (open && !new RegExp(`</${open[1]}\\s*>`, 'i').test(t)) {
                rawBlock = open[1];
                out.push({ raw, kind: 'keep' });
                continue;
            }
            if (!t || /^<\/?[A-Za-z!]/.test(t)) {
                out.push({ raw, kind: 'keep' });
                continue;
            }
            const prefix = raw.match(PREFIX_RE)[1];
            const body = raw.slice(prefix.length);
            if (!body.trim() || isAlreadyTarget(body, target)) {
                out.push({ raw, kind: 'keep' });
                continue;
            }
            out.push({ raw, kind: 'tr', prefix, body, key: hash(`${target}\u0001${body}`) });
        }
        return out;
    }

    const QUOTE_RE = /"[^"\n]+"|“[^”\n]+”|「[^」\n]+」|『[^』\n]+』|«[^»\n]+»/g;

    // View 4: narration translated, quoted dialogue kept in the original. null = could not match quotes.
    function mixQuotes(orig, tr) {
        const oq = orig.match(QUOTE_RE) || [];
        if (!oq.length) return tr;
        const tq = tr.match(QUOTE_RE) || [];
        if (tq.length !== oq.length) return null;
        let i = 0;
        return tr.replace(QUOTE_RE, () => oq[i++]);
    }

    // View 5: narration translated, each translated quote followed by its original quote (small).
    function pairQuotes(orig, tr) {
        const oq = orig.match(QUOTE_RE) || [];
        if (!oq.length) return tr;
        const tq = tr.match(QUOTE_RE) || [];
        if (tq.length !== oq.length) return null;
        let i = 0;
        return tr.replace(QUOTE_RE, (q) => {
            const o = oq[i++];
            return q === o ? q : `${q}<span class="rs-q">${safeSeg(o)}</span>`;
        });
    }

    // SillyTavern pairs quotes, `code` and *italics* across the whole line, so an unpaired mark in the
    // translation could pair with one in the original span. Neutralize unpaired marks per segment.
    const QUOTE_PAIRS = [['"', '"'], ['\u201c', '\u201d'], ['\u00ab', '\u00bb'], ['\u300c', '\u300d'], ['\u300e', '\u300f'], ['\uff02', '\uff02'], ['`', '`']];
    const SINGLE_STAR = /(?<!\*)\*(?!\*)/g;
    const chars = (s, ch) => s.split(ch).length - 1;

    function safeSeg(seg) {
        const parts = String(seg).split(/(<[^>]*>)/); // odd indexes are tags
        const text = parts.filter((_, i) => i % 2 === 0).join('');
        const bad = new Set();
        for (const [a, b] of QUOTE_PAIRS) {
            const odd = a === b ? chars(text, a) % 2 === 1 : chars(text, a) !== chars(text, b);
            if (odd) { bad.add(a); bad.add(b); }
        }
        const stars = (text.match(SINGLE_STAR) || []).length % 2 === 1;
        const t = text.trim();
        const starMode = !stars ? '' : /^\*(?!\*)/.test(t) ? 'end' : /(?<!\*)\*$/.test(t) ? 'start' : 'escape';
        let out = parts.map((p, i) => {
            if (i % 2) return p;
            let r = bad.size ? [...p].map((ch) => (bad.has(ch) ? `&#${ch.codePointAt(0)};` : ch)).join('') : p;
            if (starMode === 'escape') r = r.replace(SINGLE_STAR, '&#42;');
            return r;
        }).join('');
        if (starMode === 'end') out = out.replace(/(\s*)$/, '*$1');
        if (starMode === 'start') out = out.replace(/^(\s*)/, '$1*');
        return out;
    }

    function buildDisplay(lines, cache, view) {
        let any = false;
        const text = lines.map((l) => {
            if (l.kind !== 'tr') return l.raw;
            const tr = cache[l.key];
            if (typeof tr !== 'string' || !tr.trim() || tr.trim() === l.body.trim()) return l.raw;
            any = true;
            let shown = tr;
            let cls = 'rs-l';
            const v = Number(view);
            if (v === 4 || v === 5) {
                const mixed = v === 4 ? mixQuotes(l.body, tr) : pairQuotes(l.body, tr);
                if (mixed === null) cls += ' rs-miss';
                else shown = mixed;
            }
            return `${l.prefix}<span class="${cls}"><span class="rs-t">${safeSeg(shown)}</span><span class="rs-o">${safeSeg(l.body)}</span></span>`;
        }).join('\n');
        return any ? text : null;
    }

    const isTranslated = (msg) => typeof msg?.extra?.display_text === 'string' && msg.extra.display_text.includes('class="rs-l');

    // ---------- glossary & style (per bot / per chat) ----------
    function canUseChar() {
        const c = ctx();
        return !c.groupId && c.characterId !== undefined && c.characterId !== null && !!c.characters?.[c.characterId];
    }

    function readScope(where) {
        const c = ctx();
        if (where === 'char') {
            if (!canUseChar()) return {};
            return c.characters[c.characterId]?.data?.extensions?.[ID] ?? {};
        }
        return c.chatMetadata?.[ID] ?? {};
    }

    async function writeScope(where, patch) {
        const c = ctx();
        if (where === 'char') {
            if (!canUseChar()) return false;
            const next = { ...readScope('char'), ...patch };
            await c.writeExtensionField(c.characterId, ID, next);
            return true;
        }
        if (!c.chatMetadata) return false;
        c.chatMetadata[ID] = { ...(c.chatMetadata[ID] ?? {}), ...patch };
        c.saveMetadataDebounced();
        return true;
    }

    function parseGlossary(text) {
        const map = new Map();
        for (const line of String(text ?? '').split('\n')) {
            const m = line.match(/^\s*(.+?)\s*(?:=|->|→)\s*(.+?)\s*$/);
            if (m && m[1] && m[2]) map.set(m[1], m[2]);
        }
        return map;
    }

    function currentGlossary() {
        const s = settings();
        if (!s.glossaryOn) return new Map();
        // bot terms first, chat terms win on conflict
        return new Map([...parseGlossary(readScope('char').glossary), ...parseGlossary(readScope('chat').glossary)]);
    }

    function currentStyle() {
        const s = settings();
        if (!s.styleOn) return '';
        const chat = String(readScope('chat').style ?? '').trim();
        return chat || String(readScope('char').style ?? '').trim();
    }

    // ---------- translation request ----------
    // Short per-language hints (only the target's line is sent).
    const LANG_TIPS = {
        Korean: 'Korean: keep each character\'s casual (banmal) or polite (jondaetmal) speech consistent; drop needless he/she pronouns and stiff passives.',
        Japanese: 'Japanese: keep each character\'s speech style (polite or casual, first-person pronoun) consistent.',
    };
    function buildSystemPrompt(langName, glossary, style) {
        const parts = [
            `Translate each <s> segment of roleplay fiction into ${langName}.`,
            'Reply only with lines of the form <s id="N">translation</s>, same ids, one line each. Never merge, split or skip segments.',
            'Keep Markdown markers, HTML tags, {{macros}} and quotation marks. Copy segments that need no translation unchanged.',
            'Keep every fact, name and the order of events; never add or drop content. Write the way a native novelist would, not word for word: carry idioms, jokes, sound effects and terms of address over by their effect.',
            'Keep each speaker\'s voice and politeness level the same from line to line. Leave names, code and anything you are unsure of as in the source. No notes or explanations.',
        ];
        const tip = LANG_TIPS[langName];
        if (tip) parts.push(tip);
        if (glossary.size) {
            parts.push('Glossary (use these):');
            for (const [src, dst] of glossary) parts.push(`- ${src} => ${dst}`);
        }
        if (style) {
            parts.push(`Reader's style instructions: ${style}`);
        }
        return parts.join('\n');
    }

    function pickGlossary(glossary, text) {
        const low = text.toLowerCase();
        const out = new Map();
        for (const [src, dst] of glossary) if (low.includes(src.toLowerCase())) out.set(src, dst);
        return out;
    }

    function parseReply(text) {
        const clean = String(text ?? '').replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
        const out = new Map();
        const re = /<s\s+id\s*=\s*["']?(\d+)["']?\s*>([\s\S]*?)<\/s>/gi;
        let m;
        while ((m = re.exec(clean))) {
            const val = m[2].replace(/\s*\n\s*/g, ' ').trim();
            if (val) out.set(Number(m[1]), val);
        }
        return out;
    }

    async function sendOnce(bodies, s) {
        const c = ctx();
        const service = c.ConnectionManagerRequestService;
        if (!service) throw new Error('이 실리태번 버전에는 연결 프로필 기능이 없어요.');
        const langName = LANGS[s.target]?.en ?? 'Korean';
        const joined = bodies.join('\n');
        const system = buildSystemPrompt(langName, pickGlossary(currentGlossary(), joined), currentStyle());
        const user = bodies.map((b, i) => `<s id="${i + 1}">${b}</s>`).join('\n');
        const messages = [
            { role: 'system', content: system },
            { role: 'user', content: user },
        ];
        const res = await service.sendRequest(
            s.profile,
            messages,
            Number(s.maxTokens) || DEFAULTS.maxTokens,
            { includePreset: false, includeInstruct: false },
            { temperature: 0.3 },
        );
        const content = typeof res === 'string' ? res : res?.content;
        const got = parseReply(content);
        return bodies.map((_, i) => got.get(i + 1));
    }

    // Translates a list of line bodies; missing lines get one more request with just those lines.
    async function translateBodies(bodies, s) {
        const results = new Array(bodies.length);
        const batches = [];
        let cur = [];
        let chars = 0;
        bodies.forEach((b, i) => {
            if (cur.length && (cur.length >= BATCH_LINES || chars + b.length > BATCH_CHARS)) {
                batches.push(cur);
                cur = [];
                chars = 0;
            }
            cur.push(i);
            chars += b.length;
        });
        if (cur.length) batches.push(cur);

        for (const batch of batches) {
            const first = await sendOnce(batch.map((i) => bodies[i]), s);
            batch.forEach((i, j) => { results[i] = first[j]; });
            const missing = batch.filter((i) => !results[i]);
            if (missing.length) {
                const retry = await sendOnce(missing.map((i) => bodies[i]), s);
                missing.forEach((i, j) => { results[i] = retry[j]; });
            }
        }
        return results;
    }

    function errorText(e) {
        let msg = e?.message || String(e);
        if (e?.cause?.message) msg += ` (${e.cause.message})`;
        return msg;
    }

    // ---------- applying to messages ----------
    function mesEl(id) {
        return document.querySelector(`#chat .mes[mesid="${id}"]`);
    }

    let warnedTags = false;
    function render(id, msg) {
        const c = ctx();
        if (!warnedTags && c.powerUserSettings?.encode_tags && isTranslated(msg)) {
            warnedTags = true;
            toastr.warning('사용자 설정의 "응답에 태그 표시(Show Tags in Responses)"가 켜져 있어서 번역이 <span> 글자로 보일 수 있어요. 그 설정을 꺼 주세요.', NAME, { timeOut: 12000 });
        }
        if (mesEl(id)) {
            c.updateMessageBlock(Number(id), msg);
            // HTML cards (code blocks with <body>) are drawn by Tavern Helper; ask it to draw again.
            if (/```|~~~/.test(msg.mes ?? '')) c.eventSource.emit(TH_RENDER_EVENT, Number(id));
        }
        syncButton(id);
    }

    // Rebuilds display_text from the cache only (no request). Returns true when something changed.
    function rebuild(id, msg, { draw = true } = {}) {
        const s = settings();
        const store = msg?.extra?.[ID];
        if (!store?.c) return false;
        const lines = parseLines(msg.mes, s.target);
        const text = buildDisplay(lines, store.c, s.view);
        const before = msg.extra.display_text;
        if (text) msg.extra.display_text = text;
        else if (isTranslated(msg)) delete msg.extra.display_text;
        const changed = before !== msg.extra.display_text;
        if (changed && draw) render(id, msg);
        return changed;
    }

    function canTranslate(msg) {
        return msg && !msg.is_user && !msg.is_system && typeof msg.mes === 'string' && msg.mes.trim();
    }

    async function translateMessage(id, { force = false, quiet = false } = {}) {
        const s = settings();
        id = Number(id);
        const c = ctx();
        const msg = c.chat?.[id];
        if (!canTranslate(msg)) return;
        if (!s.profile) {
            if (!quiet) toastr.warning('확장 설정의 🗝 로제타 칸에서 번역에 쓸 연결 프로필을 먼저 골라 주세요.', NAME);
            return;
        }
        if (busy.has(id)) return;

        const chatId = c.getCurrentChatId?.();
        const mes = msg.mes;
        const lines = parseLines(mes, s.target);
        const store = msg.extra?.[ID];
        const cache = (!force && store?.t === s.target && store.c) ? { ...store.c } : {};
        const todo = [];
        const seen = new Set();
        for (const l of lines) {
            if (l.kind === 'tr' && !(l.key in cache) && !seen.has(l.key)) {
                seen.add(l.key);
                todo.push(l);
            }
        }

        busy.add(id);
        syncButton(id);
        try {
            if (todo.length) {
                const out = await translateBodies(todo.map((l) => l.body), s);
                todo.forEach((l, i) => { if (out[i]) cache[l.key] = out[i]; });
                const failed = out.filter((x) => !x).length;
                if (failed && !quiet) toastr.warning(`${failed}줄은 번역이 안 와서 원문 그대로 뒀어요. 🔄 다시 번역으로 한 번 더 해 볼 수 있어요.`, NAME);
            }
            // the chat or the message changed while we were waiting: drop the result
            const now = ctx();
            if (now.getCurrentChatId?.() !== chatId || now.chat?.[id] !== msg || msg.mes !== mes) return;

            const keep = {};
            for (const l of lines) if (l.kind === 'tr' && l.key in cache) keep[l.key] = cache[l.key];
            msg.extra = msg.extra || {};
            msg.extra[ID] = { t: s.target, c: keep };
            const text = buildDisplay(lines, keep, s.view);
            if (!todo.length && text && text === msg.extra.display_text) return; // nothing new (e.g. greeting reopened)
            if (text) msg.extra.display_text = text;
            else delete msg.extra.display_text;
            if (!text && !quiet && !todo.length) toastr.info('번역할 줄이 없어요 (이미 같은 언어예요).', NAME);
            render(id, msg);
            await now.saveChat();
        } catch (e) {
            console.error(`[${ID}] translate failed`, e);
            if (!quiet || s.when === 'auto') toastr.error(`번역하지 못했어요: ${errorText(e)}`, NAME);
        } finally {
            busy.delete(id);
            syncButton(id);
        }
    }

    function applyFlip(id) {
        const el = mesEl(id);
        if (el) el.classList.toggle('rs-flip', flipped.has(Number(id)));
    }

    function syncButton(id) {
        const el = mesEl(id);
        if (!el) return;
        const btn = el.querySelector('.rs-btn');
        if (!btn) return;
        const msg = ctx().chat?.[Number(id)];
        const working = busy.has(Number(id));
        btn.classList.toggle('rs-busy', working);
        btn.classList.toggle('fa-spin', working);
        btn.classList.toggle('fa-spinner', working);
        btn.classList.toggle('fa-language', !working);
        const done = isTranslated(msg);
        btn.classList.toggle('rs-done', done);
        btn.title = working ? '번역하는 중…' : done ? (flipped.has(Number(id)) ? '번역 보기' : '원문 보기') : '번역하기';
        applyFlip(id);
    }

    // ---------- message buttons ----------
    function buttonHtml() {
        return '<div class="mes_button rs-btn fa-solid fa-language" title="번역하기"></div>';
    }
    function redoHtml() {
        return '<div class="mes_button rs-redo fa-solid fa-rotate" title="🗝 처음부터 다시 번역"></div>';
    }

    function addButtonsTo(root) {
        const buttons = root.querySelector('.mes_buttons');
        if (!buttons) return;
        if (!buttons.querySelector('.rs-btn')) {
            const edit = buttons.querySelector('.mes_edit');
            (edit ?? buttons.lastElementChild)?.insertAdjacentHTML(edit ? 'beforebegin' : 'afterend', buttonHtml());
        }
        const extra = root.querySelector('.extraMesButtons');
        if (extra && !extra.querySelector('.rs-redo')) extra.insertAdjacentHTML('afterbegin', redoHtml());
    }

    function installButtons() {
        // the template is cloned for every new message, including ones loaded with "Show more messages"
        const tpl = document.querySelector('#message_template');
        if (tpl) addButtonsTo(tpl);
        document.querySelectorAll('#chat .mes').forEach((el) => {
            addButtonsTo(el);
            syncButton(el.getAttribute('mesid'));
        });
    }

    function onChatClick(ev) {
        const t = ev.target;
        if (!(t instanceof Element)) return;
        const btn = t.closest('.rs-btn');
        if (btn) {
            ev.stopPropagation();
            const id = Number(btn.closest('.mes')?.getAttribute('mesid'));
            if (Number.isNaN(id)) return;
            const msg = ctx().chat?.[id];
            if (busy.has(id)) return;
            if (isTranslated(msg)) {
                if (flipped.has(id)) flipped.delete(id);
                else flipped.add(id);
                syncButton(id);
            } else {
                flipped.delete(id);
                translateMessage(id);
            }
            return;
        }
        const redo = t.closest('.rs-redo');
        if (redo) {
            ev.stopPropagation();
            const id = Number(redo.closest('.mes')?.getAttribute('mesid'));
            if (!Number.isNaN(id)) {
                flipped.delete(id);
                translateMessage(id, { force: true });
            }
            return;
        }
        // views 2, 4, 5: tap a line to peek at its original
        const line = t.closest('.mes_text .custom-rs-l');
        if (line && document.body.classList.contains('rs-tap')) {
            if (t.closest('a, button, input, textarea, select, summary, iframe')) return;
            if (String(window.getSelection?.() ?? '').length) return;
            line.classList.toggle('rs-open');
        }
    }

    // ---------- events ----------
    async function onReceived(id) {
        const s = settings();
        if (!s.enabled || s.when !== 'auto') return;
        await translateMessage(id, { quiet: true });
    }

    async function onUpdated(id) {
        const s = settings();
        if (!s.enabled) return;
        const msg = ctx().chat?.[Number(id)];
        if (!canTranslate(msg)) return;
        const hadTranslation = !!msg.extra?.[ID];
        if (s.when === 'auto' || hadTranslation) await translateMessage(id, { quiet: true });
    }

    function onSwiped(id) {
        const msg = ctx().chat?.[Number(id)];
        flipped.delete(Number(id));
        if (msg && !isTranslated(msg) && msg.extra?.[ID]) rebuild(id, msg);
        else syncButton(id);
    }

    function onChatChanged() {
        flipped.clear();
        busy.clear();
        installButtons();
        refreshScopeUI();
    }

    async function rebuildAll() {
        const c = ctx();
        let changed = false;
        (c.chat ?? []).forEach((msg, id) => {
            if (msg?.extra?.[ID] && rebuild(id, msg)) changed = true;
        });
        if (changed) await c.saveChat();
    }

    async function clearChat() {
        const c = ctx();
        const { Popup, POPUP_RESULT } = c;
        const ok = await Popup.show.confirm('이 채팅 번역 지우기', '이 채팅의 번역을 모두 지우고 원문만 보이게 할까요? 원문은 그대로 남아요.');
        if (ok !== POPUP_RESULT.AFFIRMATIVE) return;
        (c.chat ?? []).forEach((msg, id) => {
            if (!msg?.extra) return;
            const had = isTranslated(msg) || msg.extra[ID];
            delete msg.extra[ID];
            if (isTranslated(msg)) delete msg.extra.display_text;
            if (had) render(id, msg);
        });
        flipped.clear();
        await c.saveChat();
        toastr.success('이 채팅의 번역을 지웠어요.', NAME);
    }

    // ---------- settings panel ----------
    function applyBodyClasses() {
        const s = settings();
        const b = document.body;
        for (const [v] of VIEWS) b.classList.toggle(`rs-view-${v}`, Number(s.view) === v);
        b.classList.toggle('rs-tap', TAP_VIEWS.includes(Number(s.view)));
        b.classList.toggle('rs-off', !s.enabled);
        const badge = document.getElementById(`${ID}_badge`);
        if (badge) {
            badge.textContent = s.enabled ? '켜짐' : '꺼짐';
            badge.classList.toggle('rs-badge-off', !s.enabled);
        }
    }

    function panelHtml() {
        const langOpts = Object.entries(LANGS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
        const viewOpts = VIEWS.map(([v, title, desc]) => `
                        <label class="rs-view">
                            <input type="radio" name="${ID}_view" value="${v}">
                            <span class="rs-view-text"><b>${title}</b><small>${desc}</small></span>
                        </label>`).join('');
        const seg = (field) => `
                            <div class="rs-seg" data-field="${field}" title="어디에 저장할까요?">
                                <button type="button" data-where="char">이 봇</button>
                                <button type="button" data-where="chat">이 채팅</button>
                            </div>`;
        return `
        <div id="${ID}_settings" class="extension_settings rs-panel">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b class="rs-title">${NAME}<span id="${ID}_badge" class="rs-badge"></span></b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content rs-body">
                    <section class="rs-sec">
                        <label class="checkbox_label rs-main-toggle"><input id="${ID}_enabled" type="checkbox"><span>로제타 켜기</span></label>

                        <div class="rs-field">
                            <label for="${ID}_when">언제 번역할까요?</label>
                            <select id="${ID}_when" class="text_pole">
                                <option value="auto">AI 답이 오면 바로 자동으로</option>
                                <option value="button">번역 버튼을 누를 때만</option>
                            </select>
                        </div>

                        <div class="rs-field">
                            <label for="${ID}_target">어떤 말로 바꿀까요?</label>
                            <select id="${ID}_target" class="text_pole">${langOpts}</select>
                            <small>원문 언어는 알아서 알아봐요. 이미 이 언어인 줄은 건너뛰어요.</small>
                        </div>

                        <div class="rs-field">
                            <label for="${ID}_profile">번역에 쓸 연결 프로필</label>
                            <select id="${ID}_profile" class="text_pole"></select>
                            <small id="${ID}_profile_note">맨 위 🔌 연결 화면에서 만든 연결 프로필 중에 골라요. 키는 로제타가 따로 저장하지 않아요.</small>
                        </div>

                        <div class="rs-field">
                            <label for="${ID}_max">한 번에 받을 최대 길이 (토큰)</label>
                            <input id="${ID}_max" type="number" class="text_pole" min="256" max="32000" step="256">
                        </div>
                    </section>

                    <section class="rs-sec">
                        <h4 class="rs-sec-title">보기 방식</h4>
                        <div class="rs-views">${viewOpts}
                        </div>
                    </section>

                    <section class="rs-sec">
                        <div class="rs-sec-head">
                            <label class="checkbox_label"><input id="${ID}_gon" type="checkbox"><span>용어집</span></label>
                            ${seg('glossary')}
                        </div>
                        <textarea id="${ID}_glossary" class="text_pole" rows="4" placeholder="한 줄에 하나씩: 원문 = 번역&#10;예) Seraphina = 세라피나&#10;Lord = 영주님"></textarea>
                        <small class="rs-where-note" data-field="glossary"></small>
                    </section>

                    <section class="rs-sec">
                        <div class="rs-sec-head">
                            <label class="checkbox_label"><input id="${ID}_son" type="checkbox"><span>문체 지시</span></label>
                            ${seg('style')}
                        </div>
                        <textarea id="${ID}_style" class="text_pole" rows="3" placeholder="예) 반말로, 서술은 소설처럼 담담하게"></textarea>
                        <small class="rs-where-note" data-field="style"></small>
                    </section>

                    <div class="rs-actions">
                        <div id="${ID}_redraw" class="menu_button menu_button_icon"><i class="fa-solid fa-wand-magic-sparkles"></i><span>보기 방식 다시 적용</span></div>
                        <div id="${ID}_clear" class="menu_button menu_button_icon"><i class="fa-solid fa-eraser"></i><span>이 채팅 번역 지우기</span></div>
                    </div>
                </div>
            </div>
        </div>`;
    }

    function $id(suffix) {
        return document.getElementById(`${ID}_${suffix}`);
    }

    const scopeTimers = {};
    function refreshScopeUI() {
        const s = settings();
        const charOk = canUseChar();
        for (const field of ['glossary', 'style']) {
            const whereKey = `${field}Where`;
            let where = s[whereKey];
            if (where === 'char' && !charOk) where = 'chat';
            document.querySelectorAll(`#${ID}_settings .rs-seg[data-field="${field}"] button`).forEach((b) => {
                b.classList.toggle('rs-on', b.dataset.where === where);
                b.disabled = b.dataset.where === 'char' && !charOk;
            });
            const ta = $id(field);
            if (ta) {
                ta.value = String(readScope(where)[field] ?? '');
                ta.dataset.where = where;
            }
            const note = document.querySelector(`#${ID}_settings .rs-where-note[data-field="${field}"]`);
            if (note) {
                const c = ctx();
                const charName = charOk ? c.characters[c.characterId]?.name : '';
                note.textContent = where === 'char'
                    ? `'${charName}' 캐릭터 카드에 저장돼요. 이 봇의 모든 채팅에 써요.`
                    : (charOk ? '지금 이 채팅에만 저장돼요.' : '단체 채팅이거나 캐릭터가 없어서 이 채팅에만 저장돼요.');
                if (field === 'glossary') note.textContent += ' 봇과 채팅 둘 다 있으면 합쳐서 쓰고, 겹치면 채팅 쪽이 이겨요.';
                if (field === 'style') note.textContent += ' 채팅 쪽에 적은 게 있으면 그걸 써요.';
            }
        }
    }

    function bindPanel() {
        const s = settings();
        const en = $id('enabled');
        en.checked = !!s.enabled;
        en.addEventListener('change', () => { s.enabled = en.checked; saveSettings(); applyBodyClasses(); });

        const when = $id('when');
        when.value = s.when;
        when.addEventListener('change', () => { s.when = when.value; saveSettings(); });

        const target = $id('target');
        target.value = LANGS[s.target] ? s.target : 'ko';
        target.addEventListener('change', () => { s.target = target.value; saveSettings(); });

        const max = $id('max');
        max.value = s.maxTokens;
        max.addEventListener('change', () => {
            const n = Math.round(Number(max.value));
            s.maxTokens = Number.isFinite(n) && n >= 256 ? n : DEFAULTS.maxTokens;
            max.value = s.maxTokens;
            saveSettings();
        });

        document.querySelectorAll(`input[name="${ID}_view"]`).forEach((r) => {
            r.checked = Number(r.value) === Number(s.view);
            r.addEventListener('change', async () => {
                if (!r.checked) return;
                s.view = Number(r.value);
                saveSettings();
                applyBodyClasses();
                await rebuildAll();
            });
        });

        const gon = $id('gon');
        gon.checked = !!s.glossaryOn;
        gon.addEventListener('change', () => { s.glossaryOn = gon.checked; saveSettings(); });
        const son = $id('son');
        son.checked = !!s.styleOn;
        son.addEventListener('change', () => { s.styleOn = son.checked; saveSettings(); });

        document.querySelectorAll(`#${ID}_settings .rs-seg button`).forEach((b) => {
            b.addEventListener('click', () => {
                const field = b.closest('.rs-seg').dataset.field;
                s[`${field}Where`] = b.dataset.where;
                saveSettings();
                refreshScopeUI();
            });
        });

        for (const field of ['glossary', 'style']) {
            const ta = $id(field);
            ta.addEventListener('input', () => {
                clearTimeout(scopeTimers[field]);
                const where = ta.dataset.where || 'chat';
                const value = ta.value;
                scopeTimers[field] = setTimeout(() => {
                    writeScope(where, { [field]: value }).catch((e) => console.error(`[${ID}] save ${field}`, e));
                }, 600);
            });
        }

        $id('redraw').addEventListener('click', () => rebuildAll());
        $id('clear').addEventListener('click', () => clearChat());

        // connection profiles
        const c = ctx();
        const note = $id('profile_note');
        try {
            c.ConnectionManagerRequestService.handleDropdown(`#${ID}_profile`, s.profile, (profile) => {
                s.profile = profile?.id ?? '';
                saveSettings();
            });
            const first = $id('profile').querySelector('option[value=""]');
            if (first) first.textContent = '— 연결 프로필 고르기 —';
        } catch (e) {
            console.warn(`[${ID}] connection profiles unavailable`, e);
            $id('profile').disabled = true;
            note.textContent = '연결 프로필(Connection Profiles) 확장이 꺼져 있어요. 확장 관리에서 켜 주세요.';
        }

        refreshScopeUI();
    }

    // ---------- start ----------
    function init() {
        const c = ctx();
        settings();
        const host = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
        if (host && !document.getElementById(`${ID}_settings`)) {
            host.insertAdjacentHTML('beforeend', panelHtml());
            bindPanel();
        }
        applyBodyClasses();
        installButtons();
        document.getElementById('chat')?.addEventListener('click', onChatClick, true);

        const et = c.eventTypes;
        c.eventSource.on(et.MESSAGE_RECEIVED, onReceived);
        c.eventSource.on(et.MESSAGE_UPDATED, onUpdated);
        c.eventSource.on(et.MESSAGE_SWIPED, onSwiped);
        c.eventSource.on(et.CHAT_CHANGED, onChatChanged);
        c.eventSource.on(et.MORE_MESSAGES_LOADED, installButtons);
        c.eventSource.on(et.CHARACTER_MESSAGE_RENDERED, (id) => syncButton(id));
        c.eventSource.on(et.MESSAGE_DELETED, () => { flipped.clear(); installButtons(); });
        console.log(`[${ID}] ready`);
    }

    const { eventSource, eventTypes } = SillyTavern.getContext();
    eventSource.on(eventTypes.APP_READY, init);
})();
