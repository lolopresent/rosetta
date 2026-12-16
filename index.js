// 📜 로제타 — translates AI replies line by line, keeps the original text untouched.
// The chat message (mes) is never changed; only message.extra.display_text is set,
// so the main AI keeps reading the original language.
(() => {
    'use strict';

    // Rename here only: settings key, card/chat storage key and DOM ids all come from ID.
    const ID = 'rosetta';
    const NAME = '📜 로제타';

    // Folder URL of this script, taken from the stack while the module runs, so the version can be read
    // from manifest.json whatever folder name the extension was installed under.
    const BASE_URL = (() => {
        const m = String(new Error().stack ?? '').match(/(https?:\/\/[^\s)]+?\/)index\.js/);
        return m ? m[1] : '';
    })();

    const DEFAULTS = {
        enabled: true,
        when: 'auto',          // 'auto' | 'button'
        target: 'ko',
        profile: '',
        view: 1,               // 1..5, see VIEWS
        maxTokens: 4096,
        glossaryOn: true,
        autoGlossary: true,    // collect names and terms automatically into this chat's glossary
        styleOn: true,
        presetAuto: true,      // pick the preset by the source text's language
        presetId: '',          // preset shown in the panel (and used when presetAuto is off)
        guidePreset: 'full',   // 'full' | 'short' | 'custom'
        guide: '',             // custom translation guidance (guidePreset 'custom')
        tab: 'main',           // last open settings tab
        refOn: true,
        menuOn: true,          // show 📜 로제타 entries in the input bar's wand menu           // make one short voice summary per chat from the bot card + lorebook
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

    // ---------- presets: glossary + style, picked by the source language ----------
    // Older versions kept a glossary and style per bot and per chat. Those typed values are no longer used;
    // the old global glossary and style become the first preset. Collected terms and voices stay per chat.
    const PRESET_LANGS = [
        ['any', '모든 언어'],
        ['en', '영어 (라틴 문자)'],
        ['ja', '일본어'],
        ['zh', '중국어'],
        ['ko', '한국어'],
        ['ru', '러시아어'],
    ];
    const langLabel = (k) => PRESET_LANGS.find(([v]) => v === k)?.[1] ?? '모든 언어';

    function canUseChar() {
        const c = ctx();
        return !c.groupId && c.characterId !== undefined && c.characterId !== null && !!c.characters?.[c.characterId];
    }

    function presets() {
        const s = settings();
        if (!Array.isArray(s.presets) || !s.presets.length) {
            s.presets = [{ id: 'p1', name: '범용', lang: 'any', glossary: String(s.glossary ?? ''), style: String(s.style ?? '') }];
            s.presetId = 'p1';
            saveSettings();
        }
        return s.presets;
    }

    function shownPreset() {
        const list = presets();
        return list.find((p) => p.id === settings().presetId) ?? list[0];
    }

    // Rough script count; good enough to tell Chinese, Japanese, Korean, Cyrillic and Latin text apart.
    function detectLang(text) {
        const t = String(text ?? '').replace(/<[^>]*>/g, ' ');
        const n = (re) => (t.match(re) ?? []).length;
        const kana = n(/[\u3040-\u30ff]/g);
        const han = n(/[\u3400-\u9fff]/g);
        const hangul = n(/[\uac00-\ud7af]/g);
        const cyr = n(/[\u0400-\u04ff]/g);
        const lat = n(/[A-Za-z\u00c0-\u024f]/g);
        if (kana >= 3 || (kana && kana * 4 >= han)) return 'ja';
        const top = Math.max(han, hangul, cyr, lat);
        if (!top) return 'any';
        if (top === hangul) return 'ko';
        if (top === han) return 'zh';
        if (top === cyr) return 'ru';
        return 'en';
    }

    function presetFor(text) {
        if (!settings().presetAuto) return shownPreset();
        const list = presets();
        const lang = detectLang(text);
        return list.find((p) => p.lang === lang) ?? list.find((p) => p.lang === 'any') ?? list[0];
    }

    function savePreset(patch) {
        Object.assign(shownPreset(), patch);
        saveSettings();
    }

    function parseGlossary(text) {
        const map = new Map();
        for (const line of String(text ?? '').split('\n')) {
            const m = line.match(/^\s*(.+?)\s*(?:=|->|→)\s*(.+?)\s*$/);
            if (m && m[1] && m[2]) map.set(m[1], m[2]);
        }
        return map;
    }

    function currentGlossary(text = '') {
        if (!settings().glossaryOn) return new Map();
        // typed entries of the preset beat ones collected in this chat
        const auto = parseGlossary(ctx().chatMetadata?.[ID]?.autoGlossary);
        return new Map([...auto, ...parseGlossary(presetFor(text).glossary)]);
    }

    function currentStyle(text = '') {
        if (!settings().styleOn) return [];
        return [String(presetFor(text).style ?? '').trim()].filter(Boolean);
    }

    // ---------- story reference (bot card + lorebook) ----------
    let lastLore = [];            // lorebook entries ST activated for the latest generation

    const clip = (t, n) => {
        t = String(t ?? '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
        return t.length > n ? `${t.slice(0, n).trimEnd()}…` : t;
    };

    function findChar(msg) {
        const c = ctx();
        const list = c.characters ?? [];
        if (msg?.original_avatar) {
            const hit = list.find((x) => x?.avatar === msg.original_avatar);
            if (hit) return hit;
        }
        if (canUseChar()) return list[c.characterId];
        return list.find((x) => x?.name === msg?.name) ?? null;
    }

    function cardText(ch, budget) {
        if (!ch) return '';
        const c = ctx();
        const pick = (k) => ch.data?.[k] || ch[k] || '';
        const fill = (t) => String(t ?? '').replace(/{{char}}/gi, ch.name).replace(/{{user}}/gi, c.name1 ?? 'User');
        const parts = [`Character: ${ch.name}. The user's character is ${c.name1 ?? 'User'}.`];
        const personality = clip(fill(pick('personality')), Math.round(budget * 0.25));
        if (personality) parts.push(`Personality: ${personality}`);
        const examples = clip(fill(pick('mes_example').replace(/<START>/gi, '').trim()), Math.round(budget * 0.4));
        if (examples) parts.push(`Example dialogue:\n${examples}`);
        const used = parts.join('\n').length;
        const desc = clip(fill(pick('description')), Math.max(0, budget - used - 20));
        if (desc) parts.push(`Description: ${desc}`);
        return parts.length > 1 ? parts.join('\n') : '';
    }

    function loreText(text, budget) {
        if (budget < 80 || !lastLore.length) return '';
        const low = String(text ?? '').toLowerCase();
        const hits = (e) => (Array.isArray(e.key) ? e.key : []).some((k) => k && low.includes(String(k).toLowerCase()));
        // entries whose keys appear in this message first, then the rest
        const sorted = [...lastLore].sort((a, b) => Number(hits(b)) - Number(hits(a)));
        const out = [];
        let left = budget;
        for (const e of sorted) {
            if (left < 80) break;
            const title = clip(e.comment || (Array.isArray(e.key) ? e.key[0] : '') || 'entry', 40);
            const body = clip(e.content, Math.min(400, left - title.length - 4));
            if (!body) continue;
            const line = `[${title}] ${body}`;
            out.push(line);
            left -= line.length + 1;
        }
        return out.length ? `Lore:\n${out.join('\n')}` : '';
    }

    // ---------- auto glossary + per-character voice notes ----------
    // Both come back as short tags: <g>source = translation</g> for terms and <v>Name = how they talk</v> for
    // characters, from the one-time card reading and as a tail on normal translations. The tags are stripped
    // from the reply and saved in chatMetadata.rosetta: autoGlossary (text lines) and voices ([{name, level, note}]).
    // A voice tag reads "Name = speech level | quirks". Every character named in the text being translated gets
    // its speech level (a few tokens); only characters who speak in it also get their quirks, with a cap.
    const AUTO_MAX = 300;
    const VOICE_MAX_ROWS = 80;
    const VOICE_TAG_MAX = 30;       // named characters sent with their speech level
    const VOICE_FLAVOR_MAX = 4;     // speakers sent with their quirks too
    const VOICE_SEND_CHARS = 600;
    const QUOTE_MARK_RE = /["“”„«»「」『』＂〝〞]/;
    const VOICE_SOURCE_CHARS = 3000;
    const TAG_RE = /<([gv])>\s*([^<]*?)\s*<\/\1>/gi;
    const voiceJobs = new Map();      // chatId -> Promise
    const voiceFailed = new Set();    // chatIds whose card reading failed this session

    function takeTags(text) {
        const terms = [];
        const voices = [];
        const rest = String(text ?? '').replace(TAG_RE, (_, kind, body) => {
            const m = body.match(/^(.+?)\s*(?:=|->|→)\s*(.+)$/);
            if (m) (kind.toLowerCase() === 'g' ? terms : voices).push([m[1].trim(), m[2].trim()]);
            return '';
        });
        return { rest, terms, voices };
    }

    function chatMeta() {
        return ctx().chatMetadata?.[ID] ?? {};
    }

    function setChatMeta(patch) {
        const c = ctx();
        if (!c.chatMetadata) return false;
        c.chatMetadata[ID] = { ...(c.chatMetadata[ID] ?? {}), ...patch };
        c.saveMetadataDebounced();
        return true;
    }

    // Every glossary entry, even when 용어집 쓰기 is off (used to avoid collecting duplicates).
    function currentGlossaryAll() {
        const auto = parseGlossary(chatMeta().autoGlossary);
        return new Map([...auto, ...presets().flatMap((p) => [...parseGlossary(p.glossary)])]);
    }

    // Adds terms that are new, really appear in the source text and were not deleted by the reader.
    function addAutoTerms(terms, sourceText) {
        if (!settings().autoGlossary || !terms.length || !ctx().chatMetadata) return 0;
        const meta = chatMeta();
        const known = new Set([...currentGlossaryAll().keys()].map((k) => k.toLowerCase()));
        const skip = new Set((meta.autoSkip ?? []).map((k) => String(k).toLowerCase()));
        const low = String(sourceText ?? '').toLowerCase();
        const lines = String(meta.autoGlossary ?? '').split('\n').filter((l) => l.trim());
        let added = 0;
        for (const [src, dst] of terms) {
            const k = src.toLowerCase();
            if (!src || !dst || src.length > 60 || dst.length > 60 || src === dst) continue;
            if (known.has(k) || skip.has(k) || !low.includes(k)) continue;
            if (lines.length >= AUTO_MAX) break;
            lines.push(`${src} = ${dst}`);
            known.add(k);
            added++;
        }
        if (added) {
            setChatMeta({ autoGlossary: lines.join('\n') });
            renderRows('chat', 'glossary');
        }
        return added;
    }

    // "반말 | 말끝을 흐림" -> level + note. Without a "|", a short answer is taken as the level.
    function splitVoice(body) {
        const t = String(body ?? '').trim();
        const i = t.search(/[|｜]/);
        if (i >= 0) return { level: clip(t.slice(0, i).trim(), 20), note: clip(t.slice(i + 1).trim(), 120) };
        if (t.length <= 8 && !/[,，.;]/.test(t)) return { level: t, note: '' };
        return { level: '', note: clip(t, 120) };
    }

    const nameKeys = (name) => String(name ?? '').split(/[,，、/]/).map((x) => x.trim()).filter(Boolean);

    function getVoices() {
        const v = chatMeta().voices;
        if (!Array.isArray(v)) return [];
        // Rows saved by 1.1 previews had only {name, note}.
        return v.filter((x) => x && (x.name || x.note || x.level))
            .map((x) => ({ name: String(x.name ?? ''), level: String(x.level ?? ''), note: String(x.note ?? '') }));
    }

    // Adds a row for each character that is new, named in the source and not deleted by the reader.
    function addVoices(list, sourceText) {
        if (!settings().refOn || !list.length || !ctx().chatMetadata) return 0;
        const voices = getVoices();
        const known = new Set(voices.flatMap((v) => nameKeys(v.name)).map((k) => k.toLowerCase()));
        const skip = new Set((chatMeta().voiceSkip ?? []).map((k) => String(k).toLowerCase()));
        const low = String(sourceText ?? '').toLowerCase();
        let added = 0;
        let filled = 0;
        for (const [name, body] of list) {
            const keys = nameKeys(name);
            const { level, note } = splitVoice(body);
            if (!keys.length || !(level || note) || keys.some((k) => k.length > 40)) continue;
            if (keys.some((k) => skip.has(k.toLowerCase()))) continue;
            if (keys.some((k) => known.has(k.toLowerCase()))) {
                // Fill a missing level or note on a row we already have; never overwrite.
                const row = voices.find((v) => nameKeys(v.name).some((k) => keys.some((n) => n.toLowerCase() === k.toLowerCase())));
                if (row && !row.level && level) { row.level = level; filled++; }
                if (row && !row.note && note) { row.note = note; filled++; }
                continue;
            }
            if (!keys.some((k) => low.includes(k.toLowerCase()))) continue;
            if (voices.length >= VOICE_MAX_ROWS) break;
            voices.push({ name: keys.join(', '), level, note });
            keys.forEach((k) => known.add(k.toLowerCase()));
            added++;
        }
        if (added || filled) {
            setChatMeta({ voices });
            renderRows('chat', 'voice');
        }
        return added;
    }

    // Who has dialogue in this text: the message's own speaker, plus names that appear on a line with a quote mark.
    function speakersIn(text, speaker) {
        const quoted = String(text ?? '').split('\n').filter((l) => QUOTE_MARK_RE.test(l)).join('\n').toLowerCase();
        const sp = String(speaker ?? '').trim().toLowerCase();
        return (keys) => keys.some((k) => {
            const low = k.toLowerCase();
            return low === sp || quoted.includes(low);
        });
    }

    // Speech level for every character named in this text; quirks only for those who speak in it. Capped.
    function pickVoices(text, speaker) {
        if (!settings().refOn) return '';
        const low = `${text}\n${speaker ?? ''}`.toLowerCase();
        const speaks = speakersIn(text, speaker);
        const named = getVoices()
            .map((v) => ({ ...v, keys: nameKeys(v.name) }))
            .filter((v) => v.keys.length && v.keys.some((k) => low.includes(k.toLowerCase())));
        // Speakers first so they keep their quirks when the cap bites.
        named.sort((a, b) => Number(speaks(b.keys)) - Number(speaks(a.keys)));
        const out = [];
        let used = 0;
        let flavors = 0;
        for (const v of named) {
            if (out.length >= VOICE_TAG_MAX) break;
            const level = v.level.trim();
            const note = v.note.trim();
            const withNote = note && speaks(v.keys) && flavors < VOICE_FLAVOR_MAX;
            if (!level && !withNote) continue;
            const line = `- ${v.keys[0]}: ${[level, withNote ? note : ''].filter(Boolean).join('; ')}`;
            if (used + line.length > VOICE_SEND_CHARS) break;
            out.push(line);
            used += line.length + 1;
            if (withNote) flavors++;
        }
        return out.join('\n');
    }

    function groupMembers() {
        const c = ctx();
        if (!c.groupId) return [];
        const g = (c.groups ?? []).find((x) => x?.id === c.groupId);
        return (g?.members ?? []).map((a) => (c.characters ?? []).find((ch) => ch?.avatar === a)).filter(Boolean);
    }

    function lastBotMessage() {
        const chat = ctx().chat ?? [];
        for (let i = chat.length - 1; i >= 0; i--) if (chat[i] && !chat[i].is_user && !chat[i].is_system) return chat[i];
        return null;
    }

    function voiceSource(msg) {
        const chars = groupMembers().slice(0, 6);
        if (!chars.length) {
            const ch = findChar(msg);
            if (ch) chars.push(ch);
        }
        const per = Math.floor((VOICE_SOURCE_CHARS * 0.75) / Math.max(1, chars.length));
        const cards = chars.map((ch) => cardText(ch, per)).filter(Boolean);
        const used = cards.join('\n\n').length;
        const lore = loreText(msg?.mes, VOICE_SOURCE_CHARS - used);
        return [...cards, lore].filter(Boolean).join('\n\n');
    }

    function voicePrompt(langName) {
        return [
            `You prepare notes for a translator who turns roleplay fiction into ${langName}.`,
            `From the character cards and lore below, list each named character (at most 30), one per line as <v>Name = speech level | quirks</v>. Write the notes in English to keep them short. Speech level: the register they should use in ${langName}, 1-3 words (for Korean use the romanized names: banmal, haeyo-che, hasipsio-che, hao-che, hage-che). Quirks: verbal tics, sentence endings, how they address others, at most 12 words; leave empty if nothing stands out. Write the name exactly as spelled in the source; other names or nicknames may follow, separated by commas, before the = sign.`,
            `Then list up to 20 names, forms of address and in-world terms, one per line as <g>source = ${langName} form</g>, with the source spelling exactly.`,
            'Output only these lines.',
        ].join('\n');
    }

    // Reads the bot card(s) and active lorebook once and collects voice rows and terms.
    async function readCards(msg, s) {
        const src = voiceSource(msg);
        if (!src.trim()) return null;
        const service = ctx().ConnectionManagerRequestService;
        if (!service) return null;
        const langName = LANGS[s.target]?.en ?? 'Korean';
        const res = await service.sendRequest(
            s.profile,
            [
                { role: 'system', content: voicePrompt(langName) },
                { role: 'user', content: `<source>\n${src}\n</source>` },
            ],
            1200,
            { includePreset: false, includeInstruct: false },
            { temperature: 0.2 },
        );
        const raw = String((typeof res === 'string' ? res : res?.content) ?? '')
            .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
        const { terms, voices } = takeTags(raw);
        return { voices: addVoices(voices, src), terms: addAutoTerms(terms, src) };
    }

    // Runs the card reading the first time a chat is translated. force = the 카드 다시 읽기 button.
    async function ensureVoice(msg, s, { force = false, quiet = true } = {}) {
        if (!s.refOn) return null;
        const c = ctx();
        const chatId = c.getCurrentChatId?.();
        if (!c.chatMetadata || !chatId) return null;
        if (!force && (chatMeta().voiceMade || voiceFailed.has(chatId))) return null;
        if (voiceJobs.has(chatId)) return voiceJobs.get(chatId);
        const job = (async () => {
            setVoiceBusy(true);
            try {
                const got = await readCards(msg, s);
                if (ctx().getCurrentChatId?.() !== chatId) return null;
                if (!got) {
                    if (!quiet) toastr.info('봇 카드나 로어북에서 읽을 내용이 없어요.', NAME);
                    return null;
                }
                voiceFailed.delete(chatId);
                setChatMeta({ voiceMade: true });
                return got;
            } catch (e) {
                console.error(`[${ID}] card reading failed`, e);
                voiceFailed.add(chatId);
                if (!quiet) toastr.error(`카드를 못 읽었어요: ${errorText(e)}`, NAME);
                return null;
            } finally {
                voiceJobs.delete(chatId);
                setVoiceBusy(false);
            }
        })();
        voiceJobs.set(chatId, job);
        return job;
    }

    function setVoiceBusy(on) {
        const i = document.querySelector(`#${ID}_voice_make i`);
        if (i) i.classList.toggle('fa-spin', on);
    }

    // ---------- translation request ----------
    // Translation guidance presets (settings: 기본 번역 지시문). The reply-format rules in buildSystemPrompt stay fixed.
    const GUIDE_PRESETS = {
        full: [
            'Translate like a novelist writing natively in the target language, not word for word.',
            'Keep every fact, name, action and the order of events. Never add, drop, soften or summarize. No notes or comments.',
            'Narration: smooth prose in the source\'s tense and point of view. Dialogue: natural spoken forms; keep interjections, stammers, cut-offs and emphasis.',
            'Give each character one consistent register and one way of addressing each person; do not flatten voices.',
            'Reorder clauses into natural order and avoid translationese (needless pronouns, stiff passives). Carry idioms, jokes, curses, sound effects and titles over by their effect, in native forms.',
            'Render names and recurring terms the same way every time. Leave code, URLs and anything you are unsure of as in the source.',
        ].join('\n'),
        short: [
            'Keep every fact, name and the order of events; never add or drop content. Write the way a native novelist would, not word for word: carry idioms, jokes, sound effects and terms of address over by their effect.',
            'Keep each speaker\'s voice and politeness level the same from line to line. Leave names, code and anything you are unsure of as in the source. No notes or explanations.',
        ].join('\n'),
    };
    const DEFAULT_GUIDE = GUIDE_PRESETS.full;

    // Per-language hints (only the target's line is sent).
    const LANG_TIPS = {
        Korean: 'Korean: fix a speech level per character and relationship (banmal, haeyo-che, hasipsio-che, archaic hao-che) and keep it. Drop subjects and he/she where clear. Narration in -da style. Native onomatopoeia and mimetic words.',
        Japanese: 'Japanese specifics: keep each character\'s speech style (polite or casual, first-person pronoun) consistent.',
    };

    function currentGuide() {
        const s = settings();
        if (s.guidePreset === 'custom') return String(s.guide ?? '').trim() || DEFAULT_GUIDE;
        return GUIDE_PRESETS[s.guidePreset] ?? DEFAULT_GUIDE;
    }

    function buildSystemPrompt(langName, glossary, styles, ref = '') {
        const parts = [
            `Translate each <s> segment of roleplay fiction into ${langName}.`,
            'Reply only with lines of the form <s id="N">translation</s>, same ids, one line each. Never merge, split or skip segments.',
            'Keep Markdown markers, HTML tags, {{macros}} and quotation marks. Copy segments that need no translation unchanged.',
            currentGuide(),
        ];
        const tip = LANG_TIPS[langName];
        if (tip) parts.push(tip);
        if (ref) {
            parts.push('How these characters talk: speech level; quirks for those speaking here. Keep it; do not copy these notes into the reply:');
            parts.push(ref);
        }
        if (glossary.size) {
            parts.push('Glossary (use these):');
            for (const [src, dst] of glossary) parts.push(`- ${src} => ${dst}`);
        }
        const tail = [];
        if (settings().autoGlossary) tail.push('<g>source = translation</g> per name or term not in the glossary');
        if (settings().refOn) tail.push(`<v>Name = speech level | quirks, a few English words</v> per character not noted above`);
        if (tail.length) parts.push(`After all segments, add only new items, one per line: ${tail.join('; ')}.`);
        if (styles.length) {
            parts.push('Reader\'s notes on tone and wording (later notes win; the reply format above still applies):');
            for (const st of styles) parts.push(st);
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

    async function sendOnce(bodies, s, ref = '') {
        const c = ctx();
        const service = c.ConnectionManagerRequestService;
        if (!service) throw new Error('이 실리태번 버전에는 연결 프로필 기능이 없어요.');
        const langName = LANGS[s.target]?.en ?? 'Korean';
        const joined = bodies.join('\n');
        const system = buildSystemPrompt(langName, pickGlossary(currentGlossary(joined), joined), currentStyle(joined), ref);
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
        const { rest, terms, voices } = takeTags(typeof res === 'string' ? res : res?.content);
        if (terms.length) addAutoTerms(terms, joined);
        if (voices.length) addVoices(voices, joined);
        const got = parseReply(rest);
        return bodies.map((_, i) => got.get(i + 1));
    }

    // Translates a list of line bodies; missing lines get one more request with just those lines.
    async function translateBodies(bodies, s, ref = '') {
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
            const first = await sendOnce(batch.map((i) => bodies[i]), s, ref);
            batch.forEach((i, j) => { results[i] = first[j]; });
            const missing = batch.filter((i) => !results[i]);
            if (missing.length) {
                const retry = await sendOnce(missing.map((i) => bodies[i]), s, ref);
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
            if (!quiet) toastr.warning('확장 설정의 📜 로제타 칸에서 번역에 쓸 연결 프로필을 먼저 골라 주세요.', NAME);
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
                const out = await translateBodies(todo.map((l) => l.body), s, (await ensureVoice(msg, s), pickVoices(todo.map((l) => l.body).join('\n'), msg.name)));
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
        const done = isTranslated(msg);
        btn.classList.toggle('rs-done', done);
        btn.title = working ? '번역하는 중…' : done ? (flipped.has(Number(id)) ? '번역 보기' : '원문 보기') : '번역하기';
        applyFlip(id);
    }

    // ---------- message buttons ----------
    function buttonHtml() {
        return '<div class="mes_button rs-btn" title="번역하기"><i class="rs-orb fa-solid fa-scroll"></i></div>';
    }
    function redoHtml() {
        return '<div class="mes_button rs-redo fa-solid fa-rotate" title="📜 처음부터 다시 번역"></div>';
    }

    function addButtonsTo(root) {
        const buttons = root.querySelector('.mes_buttons');
        if (!buttons) return;
        buttons.querySelector('.rs-btn.fa-language')?.remove();   // 1.1.0 and older used a Font Awesome icon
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
        lastLore = [];
        busy.clear();
        installButtons();
        refreshScopeUI();
        // ST can finish setting the current character a moment after this event; look again.
        setTimeout(refreshScopeUI, 400);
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

    // ---------- wand menu (input bar) ----------
    function wandHtml() {
        return `<div id="${ID}_wand_container" class="extension_container">`
            + `<div id="${ID}_wand_toggle" class="list-group-item flex-container flexGap5" title="번역 켜고 끄기"><div class="extensionsMenuExtensionButton rs-wand-orb fa-solid fa-scroll"></div><span></span></div>`
            + `<div id="${ID}_wand_view" class="list-group-item flex-container flexGap5" title="누를 때마다 다음 보기 방식으로 바뀌어요"><div class="extensionsMenuExtensionButton fa-solid fa-eye"></div><span></span></div>`
            + '</div>';
    }

    function installWand() {
        const menu = document.getElementById('extensionsMenu');
        if (!menu) return false;
        if (!document.getElementById(`${ID}_wand_container`)) {
            menu.insertAdjacentHTML('beforeend', wandHtml());
            document.getElementById(`${ID}_wand_toggle`).addEventListener('click', () => {
                setEnabled(!settings().enabled);
                toastr.info(settings().enabled ? '로제타를 켰어요.' : '로제타를 껐어요.', NAME);
            });
            document.getElementById(`${ID}_wand_view`).addEventListener('click', async () => {
                const i = VIEWS.findIndex(([n]) => n === Number(settings().view));
                const next = VIEWS[(i + 1) % VIEWS.length];
                toastr.info(`보기: ${next[1]}`, NAME);
                await setView(next[0]);
            });
        }
        syncWand();
        return true;
    }

    function syncWand() {
        const s = settings();
        const box = document.getElementById(`${ID}_wand_container`);
        if (!box) return;
        box.style.display = s.menuOn ? '' : 'none';
        const t = box.querySelector(`#${ID}_wand_toggle`);
        t.querySelector('span').textContent = s.enabled ? '로제타 끄기' : '로제타 켜기';
        t.classList.toggle('rs-wand-off', !s.enabled);
        const v = VIEWS.find(([n]) => n === Number(s.view)) ?? VIEWS[0];
        box.querySelector(`#${ID}_wand_view span`).textContent = `보기: ${v[1]}`;
    }

    // Shared by the settings panel and the wand menu.
    function setEnabled(on) {
        settings().enabled = !!on;
        saveSettings();
        const en = document.getElementById(`${ID}_enabled`);
        if (en) en.checked = !!on;
        applyBodyClasses();
    }

    async function setView(v) {
        settings().view = Number(v);
        saveSettings();
        const sel = document.getElementById(`${ID}_view`);
        if (sel) sel.value = String(v);
        applyBodyClasses();
        syncViewHint();
        await rebuildAll();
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
        syncWand();
    }

    const TABS = [['main', '기본'], ['preset', '프리셋'], ['chat', '이 채팅']];

    const escAttr = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

    function rowHtml(kind, k = '', v = '', auto = false) {
        const ph = kind === 'voice' ? ['이름 (별명은 쉼표로)', '말투 (예: 반말, 말끝을 흐림)'] : ['원문', '번역'];
        return `<div class="rs-pair${auto ? ' rs-auto' : ''}" data-auto="${auto ? 1 : 0}">`
            + `<input class="text_pole rs-k" value="${escAttr(k)}" placeholder="${ph[0]}">`
            + `<span class="rs-arrow">${kind === 'voice' ? '·' : '→'}</span>`
            + `<input class="text_pole rs-v" value="${escAttr(v)}" placeholder="${ph[1]}">`
            + (auto ? '<span class="rs-tag" title="번역하다 자동으로 모은 거예요">자동</span>' : '')
            + '<button type="button" class="rs-x" title="지우기"><i class="fa-solid fa-xmark"></i></button></div>';
    }

    function voiceRowHtml(name = '', level = '', note = '') {
        return '<div class="rs-pair rs-voice" data-auto="0">'
            + `<input class="text_pole rs-k" value="${escAttr(name)}" placeholder="이름">`
            + `<input class="text_pole rs-l" value="${escAttr(level)}" placeholder="반말·존댓말 (banmal)">`
            + `<input class="text_pole rs-v" value="${escAttr(note)}" placeholder="말버릇 (대사할 때만 보내요)">`
            + '<button type="button" class="rs-x" title="지우기"><i class="fa-solid fa-xmark"></i></button></div>';
    }

    function listHtml(where, kind, add = true) {
        return `<div class="rs-list" data-scope="${where}" data-kind="${kind}"></div>`
            + (add ? `<button type="button" class="menu_button rs-add" data-scope="${where}" data-kind="${kind}"><i class="fa-solid fa-plus"></i><span>추가</span></button>` : '');
    }

    // Character voices work by themselves; the rows sit folded away for fixing only.
    function voiceBox() {
        return `
                    <details class="rs-more rs-voices">
                        <summary>인물 말투 <span id="${ID}_voice_count" class="rs-count"></span></summary>
                        <small id="${ID}_voice_note" class="rs-hint"></small>
                        <div class="rs-list" data-scope="chat" data-kind="voice"></div>
                        <div class="rs-row">
                            <button type="button" class="menu_button rs-add" data-scope="chat" data-kind="voice"><i class="fa-solid fa-plus"></i><span>추가</span></button>
                            <button type="button" id="${ID}_voice_make" class="menu_button menu_button_icon" title="봇 카드·로어북을 다시 읽고 빠진 인물과 용어 채우기"><i class="fa-solid fa-rotate"></i><span>카드 다시 읽기</span></button>
                        </div>
                    </details>`;
    }

    // Draws the rows of one list from storage (skipped while the reader is typing in it).
    function renderRows(where, kind, force = false) {
        const list = document.querySelector(`#${ID}_settings .rs-list[data-scope="${where}"][data-kind="${kind}"]`);
        if (!list || (!force && list.contains(document.activeElement))) return;
        let html = '';
        if (kind === 'voice') {
            const voices = getVoices();
            html = voices.map((v) => voiceRowHtml(v.name, v.level, v.note)).join('');
            const count = document.getElementById(`${ID}_voice_count`);
            if (count) count.textContent = voices.length ? `${voices.length}명` : '';
        } else if (where === 'preset') {
            const map = parseGlossary(shownPreset().glossary);
            html = [...map].map(([k, v]) => rowHtml('glossary', k, v)).join('');
            const count = $id('pset_count');
            if (count) count.textContent = map.size ? `${map.size}개` : '';
        } else {
            const map = parseGlossary(chatMeta().autoGlossary);
            html = [...map].map(([k, v]) => rowHtml('glossary', k, v)).join('');
            const count = $id('auto_count');
            if (count) count.textContent = map.size ? `${map.size}개` : '';
        }
        list.innerHTML = html;
    }

    function readRows(list) {
        return [...list.querySelectorAll('.rs-pair')].map((r) => ({
            k: r.querySelector('.rs-k').value.trim(),
            v: r.querySelector('.rs-v').value.trim(),
            l: r.querySelector('.rs-l')?.value.trim() ?? '',
            auto: r.dataset.auto === '1',
        }));
    }

    // Saves one list back to storage. Deleted collected rows are remembered so they are not collected again.
    async function saveRows(list) {
        const { scope, kind } = list.dataset;
        const rows = readRows(list).filter((r) => r.k);
        if (kind === 'voice') {
            const before = getVoices().flatMap((v) => nameKeys(v.name));
            const voices = rows.map((r) => ({ name: r.k, level: r.l, note: r.v }));
            const now = new Set(voices.flatMap((v) => nameKeys(v.name)).map((k) => k.toLowerCase()));
            const gone = before.filter((k) => !now.has(k.toLowerCase()));
            setChatMeta({ voices, voiceSkip: [...new Set([...(chatMeta().voiceSkip ?? []), ...gone])].slice(-300) });
            return;
        }
        const line = (r) => `${r.k} = ${r.v}`;
        if (scope === 'preset') {
            savePreset({ glossary: rows.filter((r) => r.v).map(line).join('\n') });
            const count = $id('pset_count');
            if (count) count.textContent = rows.filter((r) => r.v).length ? `${rows.filter((r) => r.v).length}개` : '';
            return;
        }
        const before = [...parseGlossary(chatMeta().autoGlossary).keys()];
        const auto = rows.filter((r) => r.v);
        const now = new Set(auto.map((r) => r.k.toLowerCase()));
        const gone = before.filter((k) => !now.has(k.toLowerCase()));
        setChatMeta({
            autoGlossary: auto.map(line).join('\n'),
            autoSkip: [...new Set([...(chatMeta().autoSkip ?? []), ...gone])].slice(-500),
        });
        const count = $id('auto_count');
        if (count) count.textContent = auto.length ? `${auto.length}개` : '';
    }

    // One switch row: label on the left (with an optional short line under it), switch on the right.
    function switchHtml(key, label, sub = '') {
        return `<label class="rs-line rs-switch" for="${ID}_${key}">`
            + `<span class="rs-lab">${label}${sub ? `<small>${sub}</small>` : ''}</span>`
            + `<input id="${ID}_${key}" type="checkbox" class="rs-sw"></label>`;
    }

    function panelHtml() {
        const langOpts = Object.entries(LANGS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
        const viewOpts = VIEWS.map(([v, title]) => `<option value="${v}">${title}</option>`).join('');
        const tabs = TABS.map(([k, label]) => `<button type="button" class="rs-tab" role="tab" data-tab="${k}">${label}</button>`).join('');
        return `
        <div id="${ID}_settings" class="extension_settings rs-panel">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b class="rs-title">${NAME}<small id="${ID}_version" class="rs-version"></small><span id="${ID}_badge" class="rs-badge"></span></b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content rs-body">
                    <div class="rs-group rs-topgroup">
                        <label class="rs-line rs-switch rs-main" for="${ID}_enabled">
                            <span class="rs-lab">로제타 켜기</span>
                            <input id="${ID}_enabled" type="checkbox" class="rs-sw">
                        </label>
                        <div class="rs-line">
                            <label class="rs-lab" for="${ID}_when">언제 번역</label>
                            <select id="${ID}_when" class="text_pole">
                                <option value="auto">AI 답이 오면 바로</option>
                                <option value="button">📜 버튼 누를 때만</option>
                            </select>
                        </div>
                    </div>

                    <div class="rs-tabs" role="tablist">${tabs}</div>

                    <div class="rs-pane" data-pane="main">
                        <div class="rs-sec">
                            <div class="rs-sec-h">번역</div>
                            <div class="rs-group">
                                <div class="rs-line">
                                    <label class="rs-lab" for="${ID}_target">번역할 말</label>
                                    <select id="${ID}_target" class="text_pole">${langOpts}</select>
                                </div>
                                <div class="rs-line">
                                    <label class="rs-lab" for="${ID}_view">보기 방식</label>
                                    <div class="rs-ctl">
                                        <select id="${ID}_view" class="text_pole">${viewOpts}</select>
                                        <small id="${ID}_view_hint" class="rs-hint"></small>
                                    </div>
                                </div>
                                <div class="rs-line">
                                    <label class="rs-lab" for="${ID}_profile" title="맨 위 🔌 화면에서 만든 연결 프로필 중에 골라요">번역 모델</label>
                                    <div class="rs-ctl">
                                        <select id="${ID}_profile" class="text_pole"></select>
                                        <small id="${ID}_profile_note" class="rs-hint rs-warn"></small>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div class="rs-sec">
                            <div class="rs-sec-h">번역에 같이 쓰기</div>
                            <div class="rs-group">
                                ${switchHtml('gon', '용어집')}
                                ${switchHtml('aon', '용어 자동 모으기', '번역하다 나온 이름을 채팅에 모아요')}
                                ${switchHtml('son', '문체 지시')}
                                ${switchHtml('ron', '인물 말투 맞추기', '봇 카드·로어북에서 말투를 읽어 둬요')}
                            </div>
                        </div>

                        <div class="rs-sec">
                            <div class="rs-sec-h">화면</div>
                            <div class="rs-group">
                                ${switchHtml('menu', '마법봉 메뉴에 보이기', '입력창 왼쪽 메뉴에서 켜고 끄기')}
                            </div>
                        </div>

                        <details class="rs-more">
                            <summary>고급 설정</summary>
                            <div class="rs-line rs-line-plain">
                                <label class="rs-lab" for="${ID}_max">최대 길이 (토큰)</label>
                                <input id="${ID}_max" type="number" class="text_pole" min="256" max="32000" step="256">
                            </div>
                            <div class="rs-field">
                                <div class="rs-line rs-line-plain">
                                    <label class="rs-lab" for="${ID}_preset">기본 지시문</label>
                                    <div class="rs-row">
                                        <select id="${ID}_preset" class="text_pole">
                                            <option value="full">촘촘하게 (권장)</option>
                                            <option value="short">짧게 (토큰 아끼기)</option>
                                            <option value="custom">직접 쓰기</option>
                                        </select>
                                        <div id="${ID}_guide_reset" class="menu_button menu_button_icon" title="촘촘하게로 되돌리기"><i class="fa-solid fa-rotate-left"></i></div>
                                    </div>
                                </div>
                                <textarea id="${ID}_guide" class="text_pole rs-mono" rows="6"></textarea>
                                <small class="rs-hint">번역할 때마다 같이 보내는 영어 지시예요. 고치면 '직접 쓰기'로 바뀌어요.</small>
                            </div>
                        </details>
                    </div>

                    <div class="rs-pane" data-pane="preset">
                        <div class="rs-group">
                            ${switchHtml('pauto', '원문 언어로 자동 고르기', '맞는 언어가 없으면 모든 언어용을 써요')}
                        </div>
                        <div class="rs-sec">
                            <div class="rs-sec-h">프리셋</div>
                            <div class="rs-group">
                                <div class="rs-line rs-line-full">
                                    <div class="rs-row">
                                        <select id="${ID}_pset" class="text_pole" title="고칠 프리셋"></select>
                                        <div id="${ID}_pset_add" class="menu_button menu_button_icon" title="새 프리셋"><i class="fa-solid fa-plus"></i></div>
                                        <div id="${ID}_pset_ren" class="menu_button menu_button_icon" title="이름 바꾸기"><i class="fa-solid fa-pen"></i></div>
                                        <div id="${ID}_pset_del" class="menu_button menu_button_icon" title="지우기"><i class="fa-solid fa-trash-can"></i></div>
                                    </div>
                                </div>
                                <div class="rs-line">
                                    <label class="rs-lab" for="${ID}_pset_lang">원문 언어</label>
                                    <select id="${ID}_pset_lang" class="text_pole">${PRESET_LANGS.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select>
                                </div>
                                <div class="rs-line">
                                    <label class="rs-lab" for="${ID}_pset_style">문체</label>
                                    <input id="${ID}_pset_style" class="text_pole" placeholder="예) 대사는 반말, 서술은 담담하게">
                                </div>
                            </div>
                            <small id="${ID}_pset_now" class="rs-hint"></small>
                        </div>
                        <details class="rs-more">
                            <summary>용어집 <span id="${ID}_pset_count" class="rs-count"></span></summary>
                            <small class="rs-hint">원문 → 번역 한 줄씩. 번역하다 나온 이름은 '이 채팅'에 알아서 모여요.</small>
                            ${listHtml('preset', 'glossary')}
                        </details>
                    </div>

                    <div class="rs-pane" data-pane="chat">
                        <small class="rs-hint">번역하면서 알아서 모은 거예요. 틀린 것만 고치면 돼요.</small>
                        <details class="rs-more">
                            <summary>모은 용어 <span id="${ID}_auto_count" class="rs-count"></span></summary>
                            ${listHtml('chat', 'glossary', false)}
                        </details>
                        ${voiceBox()}
                        <div class="rs-actions">
                            <div id="${ID}_redraw" class="menu_button menu_button_icon"><i class="fa-solid fa-wand-magic-sparkles"></i><span>보기 다시 적용</span></div>
                            <div id="${ID}_clear" class="menu_button menu_button_icon"><i class="fa-solid fa-eraser"></i><span>번역 지우기</span></div>
                        </div>
                    </div>
                </div>
            </div>
        </div>`;
    }

    function $id(suffix) {
        return document.getElementById(`${ID}_${suffix}`);
    }

    function showTab(tab) {
        const root = $id('settings');
        if (!root) return;
        root.querySelectorAll('.rs-tab').forEach((b) => b.classList.toggle('rs-on', b.dataset.tab === tab));
        root.querySelectorAll('.rs-pane').forEach((p) => p.classList.toggle('rs-shown', p.dataset.pane === tab));
    }

    function refreshScopeUI() {
        // Each part on its own, so one bad value can't leave the rest stale.
        const safe = (fn) => { try { fn(); } catch (e) { console.error(`[${ID}] panel refresh`, e); } };
        safe(syncPresetUI);
        safe(() => renderRows('chat', 'glossary'));
        safe(() => renderRows('chat', 'voice'));
        const vn = $id('voice_note');
        if (vn) {
            vn.textContent = settings().refOn
                ? '알아서 채워져요. 틀린 것만 고치면 돼요. 지운 인물은 다시 안 모아요.'
                : '기본 탭에서 인물 말투가 꺼져 있어서 지금은 안 보내요.';
        }
    }

    // The preset picker, its fields and the "지금 채팅은 …" line.
    function syncPresetUI() {
        const s = settings();
        const pick = $id('pset');
        if (!pick) return;
        const list = presets();
        const cur = shownPreset();
        pick.innerHTML = list.map((p) => `<option value="${escAttr(p.id)}">${escAttr(p.name)} · ${langLabel(p.lang)}</option>`).join('');
        pick.value = cur.id;
        $id('pset_lang').value = PRESET_LANGS.some(([v]) => v === cur.lang) ? cur.lang : 'any';
        const style = $id('pset_style');
        if (document.activeElement !== style) style.value = String(cur.style ?? '');
        $id('pset_del').classList.toggle('disabled', list.length < 2);
        $id('pauto').checked = !!s.presetAuto;
        // a different preset may be shown now, so redraw even while a row has focus
        renderRows('preset', 'glossary', pick.dataset.shown !== cur.id);
        pick.dataset.shown = cur.id;
        const now = $id('pset_now');
        if (now) {
            const msg = lastBotMessage();
            if (!s.presetAuto) now.textContent = `'${cur.name}' 프리셋만 써요.`;
            else if (msg?.mes) {
                const lang = detectLang(msg.mes);
                now.textContent = `지금 채팅은 ${langLabel(lang)} 글이라 '${presetFor(msg.mes).name}' 프리셋을 써요.`;
            } else now.textContent = '';
        }
    }

    async function askName(title, value) {
        const c = ctx();
        try {
            if (c.Popup?.show?.input) return await c.Popup.show.input(title, '', value);
        } catch (e) { console.warn(`[${ID}] name popup`, e); }
        return window.prompt(title, value);
    }

    function syncViewHint() {
        const v = VIEWS.find(([n]) => n === Number(settings().view));
        const hint = $id('view_hint');
        if (hint && v) hint.textContent = v[2];
    }

    function bindPanel() {
        const s = settings();
        const en = $id('enabled');
        en.checked = !!s.enabled;
        en.addEventListener('change', () => setEnabled(en.checked));

        const when = $id('when');
        when.value = s.when;
        when.addEventListener('change', () => { s.when = when.value; saveSettings(); });

        const target = $id('target');
        target.value = LANGS[s.target] ? s.target : 'ko';
        target.addEventListener('change', () => { s.target = target.value; saveSettings(); });

        const view = $id('view');
        view.value = String(s.view);
        syncViewHint();
        view.addEventListener('change', () => setView(view.value));

        const max = $id('max');
        max.value = s.maxTokens;
        max.addEventListener('change', () => {
            const n = Math.round(Number(max.value));
            s.maxTokens = Number.isFinite(n) && n >= 256 ? n : DEFAULTS.maxTokens;
            max.value = s.maxTokens;
            saveSettings();
        });

        const gon = $id('gon');
        gon.checked = !!s.glossaryOn;
        gon.addEventListener('change', () => { s.glossaryOn = gon.checked; saveSettings(); });
        const aon = $id('aon');
        aon.checked = !!s.autoGlossary;
        aon.addEventListener('change', () => { s.autoGlossary = aon.checked; saveSettings(); });
        const rowTimers = new WeakMap();
        const root2 = $id('settings');
        root2.addEventListener('input', (e) => {
            const list = e.target.closest('.rs-list');
            if (!list) return;
            clearTimeout(rowTimers.get(list));
            rowTimers.set(list, setTimeout(() => saveRows(list).catch((er) => console.error(`[${ID}] save rows`, er)), 500));
        });
        root2.addEventListener('click', (e) => {
            const x = e.target.closest('.rs-x');
            if (x) {
                const list = x.closest('.rs-list');
                x.closest('.rs-pair').remove();
                clearTimeout(rowTimers.get(list));
                saveRows(list).catch((er) => console.error(`[${ID}] save rows`, er));
                return;
            }
            const add = e.target.closest('.rs-add');
            if (add && !add.disabled) {
                const list = root2.querySelector(`.rs-list[data-scope="${add.dataset.scope}"][data-kind="${add.dataset.kind}"]`);
                list.insertAdjacentHTML('beforeend', add.dataset.kind === 'voice' ? voiceRowHtml() : rowHtml(add.dataset.kind));
                list.lastElementChild.querySelector('.rs-k').focus();
            }
        });
        const son = $id('son');
        son.checked = !!s.styleOn;
        son.addEventListener('change', () => { s.styleOn = son.checked; saveSettings(); });

        const ron = $id('ron');
        ron.checked = !!s.refOn;
        ron.addEventListener('change', () => { s.refOn = ron.checked; saveSettings(); refreshScopeUI(); });

        const menuOn = $id('menu');
        menuOn.checked = !!s.menuOn;
        menuOn.addEventListener('change', () => { s.menuOn = menuOn.checked; saveSettings(); syncWand(); });
        $id('voice_make').addEventListener('click', async () => {
            if (!s.profile) {
                toastr.warning('기본 탭에서 번역에 쓸 연결 프로필을 먼저 골라 주세요.', NAME);
                return;
            }
            const got = await ensureVoice(lastBotMessage(), s, { force: true, quiet: false });
            if (got) toastr.success(`카드를 다시 읽었어요. 새 인물 ${got.voices}명, 새 용어 ${got.terms}개를 더했어요.`, NAME);
        });

        const guide = $id('guide');
        const preset = $id('preset');
        const showGuide = () => {
            if (!['full', 'short', 'custom'].includes(s.guidePreset)) s.guidePreset = 'full';
            preset.value = s.guidePreset;
            guide.value = currentGuide();
        };
        showGuide();
        preset.addEventListener('change', () => {
            s.guidePreset = preset.value;
            if (s.guidePreset === 'custom' && !String(s.guide ?? '').trim()) s.guide = guide.value;
            saveSettings();
            showGuide();
        });
        guide.addEventListener('input', () => {
            s.guidePreset = 'custom';
            s.guide = guide.value;
            preset.value = 'custom';
            saveSettings();
        });
        $id('guide_reset').addEventListener('click', () => {
            s.guidePreset = 'full';
            saveSettings();
            showGuide();
        });

        const root = $id('settings');
        root.querySelectorAll('.rs-tab').forEach((b) => b.addEventListener('click', () => {
            s.tab = b.dataset.tab;
            saveSettings();
            showTab(s.tab);
            refreshScopeUI();
        }));
        // Opening the drawer also re-reads the current bot and chat.
        root.querySelector('.inline-drawer-toggle')?.addEventListener('click', () => setTimeout(refreshScopeUI, 0));
        showTab(TABS.some(([k]) => k === s.tab) ? s.tab : 'main');

        const pauto = $id('pauto');
        pauto.addEventListener('change', () => { s.presetAuto = pauto.checked; saveSettings(); syncPresetUI(); });
        $id('pset').addEventListener('change', (e) => { s.presetId = e.target.value; saveSettings(); syncPresetUI(); });
        $id('pset_lang').addEventListener('change', (e) => { savePreset({ lang: e.target.value }); syncPresetUI(); });
        const pstyle = $id('pset_style');
        let styleTimer = null;
        pstyle.addEventListener('input', () => {
            clearTimeout(styleTimer);
            styleTimer = setTimeout(() => savePreset({ style: pstyle.value.trim() }), 500);
        });
        $id('pset_add').addEventListener('click', async () => {
            const name = String(await askName('새 프리셋 이름', `프리셋 ${presets().length + 1}`) ?? '').trim();
            if (!name) return;
            const p = { id: `p${Date.now().toString(36)}`, name: name.slice(0, 30), lang: 'any', glossary: '', style: '' };
            presets().push(p);
            s.presetId = p.id;
            saveSettings();
            syncPresetUI();
        });
        $id('pset_ren').addEventListener('click', async () => {
            const cur = shownPreset();
            const name = String(await askName('프리셋 이름', cur.name) ?? '').trim();
            if (!name) return;
            savePreset({ name: name.slice(0, 30) });
            syncPresetUI();
        });
        $id('pset_del').addEventListener('click', async () => {
            const list = presets();
            if (list.length < 2) return;
            const cur = shownPreset();
            const c = ctx();
            const ok = c.Popup?.show?.confirm
                ? await c.Popup.show.confirm(`'${cur.name}' 프리셋을 지울까요?`, '용어집과 문체도 같이 지워져요.')
                : window.confirm(`'${cur.name}' 프리셋을 지울까요?`);
            if (!ok) return;
            s.presets = list.filter((p) => p !== cur);
            s.presetId = s.presets[0].id;
            saveSettings();
            syncPresetUI();
        });

        $id('redraw').addEventListener('click', () => rebuildAll());
        $id('clear').addEventListener('click', () => clearChat());

        // connection profiles
        const c = ctx();
        const note = $id('profile_note');
        try {
            c.ConnectionManagerRequestService.handleDropdown(`#${ID}_profile`, s.profile, (profile) => {
                s.profile = profile?.id ?? '';
                saveSettings();
                syncProfileNote();
            });
            const first = $id('profile').querySelector('option[value=""]');
            if (first) first.textContent = '— 연결 프로필 고르기 —';
        } catch (e) {
            console.warn(`[${ID}] connection profiles unavailable`, e);
            $id('profile').disabled = true;
            note.textContent = '연결 프로필(Connection Profiles) 확장이 꺼져 있어요. 확장 관리에서 켜 주세요.';
        }

        syncProfileNote();
        refreshScopeUI();
    }

    // Only speaks up when something needs doing.
    function syncProfileNote() {
        const note = $id('profile_note');
        const sel = $id('profile');
        if (!note || !sel || sel.disabled) return;
        note.textContent = settings().profile ? '' : '번역에 쓸 모델을 골라 주세요. 맨 위 🔌 화면에서 만든 연결 프로필이 나와요.';
    }

    async function showVersion() {
        const el = document.getElementById(`${ID}_version`);
        // Fallback: ST gives the module script an id built from its folder name.
        const src = document.querySelector(`script[id*="${ID}"][src$="index.js"]`)?.src ?? '';
        const base = BASE_URL || src.replace(/index\.js$/, '');
        if (!el || !base) return;
        try {
            const res = await fetch(`${base}manifest.json`, { cache: 'no-cache' });
            const v = res.ok ? (await res.json())?.version : '';
            if (v) el.textContent = `v${v}`;
        } catch (e) {
            console.warn(`[${ID}] version not read`, e);
        }
    }

    // ---------- start ----------
    function init() {
        const c = ctx();
        settings();
        const host = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
        if (host && !document.getElementById(`${ID}_settings`)) {
            host.insertAdjacentHTML('beforeend', panelHtml());
            bindPanel();
            showVersion();
        }
        if (!installWand()) setTimeout(installWand, 2000);
        applyBodyClasses();
        installButtons();
        document.getElementById('chat')?.addEventListener('click', onChatClick, true);

        const et = c.eventTypes;
        c.eventSource.on(et.MESSAGE_RECEIVED, onReceived);
        c.eventSource.on(et.MESSAGE_UPDATED, onUpdated);
        c.eventSource.on(et.MESSAGE_SWIPED, onSwiped);
        c.eventSource.on(et.CHAT_CHANGED, onChatChanged);
        if (et.WORLD_INFO_ACTIVATED) c.eventSource.on(et.WORLD_INFO_ACTIVATED, (entries) => { lastLore = Array.isArray(entries) ? entries : []; });
        c.eventSource.on(et.MORE_MESSAGES_LOADED, installButtons);
        c.eventSource.on(et.CHARACTER_MESSAGE_RENDERED, (id) => syncButton(id));
        c.eventSource.on(et.MESSAGE_DELETED, () => { flipped.clear(); installButtons(); });
        console.log(`[${ID}] ready`);
    }

    const { eventSource, eventTypes } = SillyTavern.getContext();
    eventSource.on(eventTypes.APP_READY, init);
})();
