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
        view: 1,               // 1..3, see VIEWS
        viewV: 2,              // 2 = views were cut to three in 1.2.0
        maxTokens: 4096,
        glossaryOn: true,
        autoGlossary: true,    // collect names and terms automatically into this chat's glossary
        styleOn: true,
        presetAuto: true,      // pick the preset by the source text's language
        presetId: '',          // preset shown in the panel (and used when presetAuto is off)
        guidePreset: 'full',   // 'full' | 'short' | 'custom'
        guide: '',             // custom translation guidance (guidePreset 'custom')
        refOn: true,           // read the bot card + lorebook once per chat for speech levels and relations
        menuOn: true,          // show 📜 로제타 entries in the input bar's wand menu
        mineOn: false,         // wand menu: translate the reader's own message into the chat's language
    };

    const LANGS = {
        ko: { label: '한국어', en: 'Korean' },
        en: { label: 'English (영어)', en: 'English' },
        ja: { label: '日本語 (일본어)', en: 'Japanese' },
        zh: { label: '中文 (중국어 간체)', en: 'Simplified Chinese' },
    };

    const VIEWS = [
        [1, '원문 병기', '줄마다 번역 아래에 원문을 작게 보여 줘요.'],
        [2, '번역문', '번역만 보여요. 원문은 메시지의 📜를 누르면 보여요.'],
        [3, '대사 병기', '서술은 번역만, 대사는 번역 옆에 원문 대사를 작게 붙여요.'],
    ];
    // 1.1.x had five views: 1 stays, 2 and 3 become 번역문, 4 and 5 become 대사 병기.
    const OLD_VIEWS = { 1: 1, 2: 2, 3: 2, 4: 3, 5: 3 };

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
        if (s.view !== undefined && s.viewV !== DEFAULTS.viewV) {
            s.view = OLD_VIEWS[Number(s.view)] ?? 1;
            s.viewV = DEFAULTS.viewV;
            ctx().saveSettingsDebounced();
        }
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
        let inStatus = false;  // inside <status>…</status>: translate, but show plain text (status-bar extensions read it)
        for (const raw of String(mes ?? '').split('\n')) {
            const t = raw.trim();
            if (/<(?:status|status_block)(?=[\s>])/i.test(t) && !/<\/(?:status|status_block)>/i.test(t)) inStatus = true;
            else if (/<\/(?:status|status_block)>/i.test(t)) inStatus = false;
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
            out.push({ raw, kind: 'tr', prefix, body, key: hash(`${target}\u0001${body}`), plain: inStatus });
        }
        return out;
    }

    const QUOTE_RE = /"[^"\n]+"|“[^”\n]+”|「[^」\n]+」|『[^』\n]+』|«[^»\n]+»/g;

    // View 3 (대사 병기): narration translated, each translated quote followed by its original quote (small).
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
            if (l.plain) return `${l.prefix}${safeSeg(tr)}`;
            let shown = tr;
            let cls = 'rs-l';
            const v = Number(view);
            if (v === 3) {
                const mixed = pairQuotes(l.body, tr);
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

    // The prompt this chat uses now: picked by the latest AI reply's language (or the chosen one).
    function inUsePreset() {
        return presetFor(lastBotMessage()?.mes ?? '');
    }

    function savePreset(patch, p = shownPreset()) {
        Object.assign(p, patch);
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
    const VOICE_REL_MAX = 4;        // relations sent per character (only toward people in the text)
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

    // "banmal | trails off | to Mina: banmal, to Boss: hasipsio-che" -> level + note + relations.
    // Without a "|", a short answer is taken as the level.
    function splitVoice(body) {
        const t = String(body ?? '').trim();
        const parts = t.split(/[|｜]/).map((x) => x.trim());
        if (parts.length > 1) {
            return { level: clip(parts[0], 20), note: clip(parts[1], 120), rel: clip(parts.slice(2).join(', '), 200) };
        }
        if (t.length <= 8 && !/[,，.;]/.test(t)) return { level: t, note: '', rel: '' };
        return { level: '', note: clip(t, 120), rel: '' };
    }

    // "to Mina: banmal, to Boss: hasipsio-che" -> [['Mina', 'banmal'], ['Boss', 'hasipsio-che']]
    function parseRel(rel) {
        return String(rel ?? '').split(/[,;，、\n]/).map((x) => x.trim().match(/^(?:to\s+)?(.+?)\s*[:=]\s*(.+)$/i))
            .filter(Boolean).map((m) => [m[1].trim(), m[2].trim()]).filter(([n, l]) => n && l && n.length <= 40);
    }

    const nameKeys = (name) => String(name ?? '').split(/[,，、/]/).map((x) => x.trim()).filter(Boolean);

    function getVoices() {
        const v = chatMeta().voices;
        if (!Array.isArray(v)) return [];
        // Rows saved by 1.1 previews had only {name, note}.
        return v.filter((x) => x && (x.name || x.note || x.level || x.rel))
            .map((x) => ({ name: String(x.name ?? ''), level: String(x.level ?? ''), note: String(x.note ?? ''), rel: String(x.rel ?? '') }));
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
            const { level, note, rel } = splitVoice(body);
            if (!keys.length || !(level || note || rel) || keys.some((k) => k.length > 40)) continue;
            if (keys.some((k) => skip.has(k.toLowerCase()))) continue;
            if (keys.some((k) => known.has(k.toLowerCase()))) {
                // Fill a missing level or note on a row we already have; never overwrite.
                const row = voices.find((v) => nameKeys(v.name).some((k) => keys.some((n) => n.toLowerCase() === k.toLowerCase())));
                if (row && !row.level && level) { row.level = level; filled++; }
                if (row && !row.note && note) { row.note = note; filled++; }
                if (row && rel) {
                    // add relations to people not listed yet; never overwrite one the row has
                    const have = new Set(parseRel(row.rel).map(([n]) => n.toLowerCase()));
                    const more = parseRel(rel).filter(([n]) => !have.has(n.toLowerCase()));
                    if (more.length) {
                        row.rel = [row.rel, ...more.map(([n, l]) => `to ${n}: ${l}`)].filter(Boolean).join(', ');
                        filled++;
                    }
                }
                continue;
            }
            if (!keys.some((k) => low.includes(k.toLowerCase()))) continue;
            if (voices.length >= VOICE_MAX_ROWS) break;
            voices.push({ name: keys.join(', '), level, note, rel });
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
            // relations only toward people who are in this text too
            const rel = parseRel(v.rel).filter(([n]) => low.includes(n.toLowerCase())).slice(0, VOICE_REL_MAX)
                .map(([n, l]) => `to ${n}: ${l}`).join(', ');
            if (!level && !withNote && !rel) continue;
            const line = `- ${v.keys[0]}: ${[level, withNote ? note : '', rel].filter(Boolean).join('; ')}`;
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
            `From the character cards and lore below, list each named character (at most 30), one per line as <v>Name = speech level | quirks | relations</v>. Write the notes in English to keep them short. Speech level: the register they use by default in ${langName}, 1-3 words (for Korean use the romanized names: banmal, haeyo-che, hasipsio-che, hao-che, hage-che). Quirks: verbal tics, sentence endings, how they address others, at most 12 words; leave empty if nothing stands out. Relations: the register they use toward specific other characters (the user's character included) when it differs from their default or is clear from the cards, as "to Name: level", comma-separated; leave empty if unknown. Write the name exactly as spelled in the source; other names or nicknames may follow, separated by commas, before the = sign.`,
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
        countTokens([{ content: voicePrompt(langName) }, { content: src }], res);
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
            'Keep every fact, name, action and the order of events. Never add, drop, soften or summarize. No notes or comments.',
            'Narration: smooth prose in the source\'s tense and point of view. Dialogue: keep interjections, stammers, cut-offs and emphasis.',
            'Give each character one way of addressing each person; do not flatten voices.',
            'Reorder clauses into natural order and avoid stiff passives. Carry idioms, jokes, curses, sound effects and titles over by their effect, in native forms.',
            'Leave code, URLs and anything you are unsure of as in the source.',
        ].join('\n'),
        short: [
            'Keep every fact, name and the order of events; never add or drop content. Carry idioms, jokes, sound effects and terms of address over by their effect.',
            'Leave code and anything you are unsure of as in the source. No notes or explanations.',
        ].join('\n'),
    };
    const DEFAULT_GUIDE = GUIDE_PRESETS.full;

    // Always sent, whatever guide is picked. No "think first" step: it only helps very large models and costs tokens.
    const QUALITY_LINES = (langName) => [
        'Translate the segments as one continuous passage; read all of them first and use the surrounding segments as context.',
        `Translate for meaning and flow, not word by word. Avoid translationese; it must read like natural ${langName} prose.`,
        'Keep the source rhythm: short clipped sentences stay short; long flowing ones may stay long. Do not smooth out the author\'s voice.',
        'Keep names, terms and each character\'s speech level identical across the chat.',
        'Dialogue must sound like real people talking.',
    ];

    // Per-language lines (only the target's are sent).
    const LANG_TIPS = {
        Korean: [
            'Do not overuse 그/그녀/그들. Prefer the name, a form of address, or omit the subject where Korean naturally would.',
            'Speech level comes from the relationship between speaker and listener. Do NOT default to 존댓말. Friends, lovers, family and rivals usually use 반말 unless the source or notes say otherwise.',
            'Narration in -da style. Native onomatopoeia and mimetic words.',
        ].join('\n'),
        Japanese: 'Japanese specifics: keep each character\'s speech style (polite or casual, first-person pronoun) consistent.',
    };

    function currentGuide() {
        const s = settings();
        if (s.guidePreset === 'custom') return String(s.guide ?? '').trim() || DEFAULT_GUIDE;
        return GUIDE_PRESETS[s.guidePreset] ?? DEFAULT_GUIDE;
    }

    function buildSystemPrompt(langName, glossary, styles, ref = '', context = false) {
        const parts = [
            `Translate each <s> segment of roleplay fiction into ${langName}.`,
            'Reply only with lines of the form <s id="N">translation</s>, same ids, one line each. Never merge, split or skip segments.',
            'Keep Markdown markers, HTML tags, {{macros}} and quotation marks. Copy segments that need no translation unchanged.',
            ...QUALITY_LINES(langName),
            currentGuide(),
        ];
        const tip = LANG_TIPS[langName];
        if (tip) parts.push(tip);
        if (context) parts.push('Text inside <context> is the surrounding passage, for reference only. Do not translate it or include it in the reply.');
        if (ref) {
            parts.push('How these characters talk (speech level; quirks for those speaking here; register toward specific people). Keep it; do not copy these notes into the reply:');
            parts.push(ref);
        }
        if (glossary.size) {
            parts.push('Glossary (use these):');
            for (const [src, dst] of glossary) parts.push(`- ${src} => ${dst}`);
        }
        const tail = [];
        if (settings().autoGlossary) tail.push('<g>source = translation</g> per name or term not in the glossary');
        if (settings().refOn) tail.push('<v>Name = speech level | quirks, a few English words | to Name: speech level</v> per character not noted above');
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

    async function sendOnce(bodies, s, ref = '', context = '') {
        const c = ctx();
        const service = c.ConnectionManagerRequestService;
        if (!service) throw new Error('이 실리태번 버전에는 연결 프로필 기능이 없어요.');
        const langName = LANGS[s.target]?.en ?? 'Korean';
        const joined = bodies.join('\n');
        const system = buildSystemPrompt(langName, pickGlossary(currentGlossary(joined), joined), currentStyle(joined), ref, !!context);
        const segs = bodies.map((b, i) => `<s id="${i + 1}">${b}</s>`).join('\n');
        const user = context ? `<context>\n${context}\n</context>\n${segs}` : segs;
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
        countTokens(messages, res);
        const { rest, terms, voices } = takeTags(typeof res === 'string' ? res : res?.content);
        if (terms.length) addAutoTerms(terms, joined);
        if (voices.length) addVoices(voices, joined);
        const got = parseReply(rest);
        return bodies.map((_, i) => got.get(i + 1));
    }

    // Translates a list of line bodies; missing lines get one more request with just those lines.
    async function translateBodies(bodies, s, ref = '', context = '') {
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
            const first = await sendOnce(batch.map((i) => bodies[i]), s, ref, context);
            batch.forEach((i, j) => { results[i] = first[j]; });
            const missing = batch.filter((i) => !results[i]);
            if (missing.length) {
                const retry = await sendOnce(missing.map((i) => bodies[i]), s, ref, context);
                missing.forEach((i, j) => { results[i] = retry[j]; });
            }
        }
        return results;
    }

    // ---------- tokens used, per chat ----------
    // Connection profiles hand back only the text, so most of the time this is an estimate from the length:
    // about one token per Korean/Chinese/Japanese character and one per four other characters.
    function estTokens(text) {
        const t = String(text ?? '');
        const wide = (t.match(/[ᄀ-ᇿ぀-ヿ㐀-鿿가-힯豈-﫿]/g) ?? []).length;
        return Math.ceil(wide + (t.length - wide) / 4);
    }

    function countTokens(messages, res) {
        const u = res?.usage;
        const sent = Number(u?.prompt_tokens ?? u?.input_tokens);
        const got = Number(u?.completion_tokens ?? u?.output_tokens);
        const exact = Number.isFinite(sent) && Number.isFinite(got);
        const out = typeof res === 'string' ? res : res?.content;
        const add = {
            in: exact ? sent : messages.reduce((n, m) => n + estTokens(m.content), 0),
            out: exact ? got : estTokens(out),
        };
        const t = chatMeta().tokens ?? {};
        if (!setChatMeta({ tokens: { in: (t.in ?? 0) + add.in, out: (t.out ?? 0) + add.out, n: (t.n ?? 0) + 1, est: !!t.est || !exact } })) return;
        syncChatRows();
    }

    // 12345 -> "1.2만", 3456 -> "3,456"
    function fmtTokens(n) {
        n = Math.round(Number(n) || 0);
        if (n >= 10000) return `${(n / 10000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0$/, '')}만`;
        return n.toLocaleString('en-US');
    }

    function tokenText() {
        const t = chatMeta().tokens;
        if (!t?.n) return '아직 없어요';
        const about = t.est ? '약 ' : '';
        return `보냄 ${about}${fmtTokens(t.in)} · 받음 ${about}${fmtTokens(t.out)}`;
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
        const same = store?.t === s.target && store.c;
        // lines the reader fixed by hand stay as they are, even on 🔄 처음부터 다시 번역
        const locked = same ? (store.lock ?? []).filter((k) => k in store.c) : [];
        const cache = same ? (force ? Object.fromEntries(locked.map((k) => [k, store.c[k]])) : { ...store.c }) : {};
        const todo = [];
        const seen = new Set();
        for (const l of lines) {
            if (l.kind === 'tr' && !(l.key in cache) && !seen.has(l.key)) {
                seen.add(l.key);
                todo.push(l);
            }
        }
        const context = neighbours(lines, todo, cache);

        busy.add(id);
        syncButton(id);
        try {
            if (todo.length) {
                await ensureVoice(msg, s);
                const ref = pickVoices([...todo.map((l) => l.body), context].join('\n'), msg.name);
                const out = await translateBodies(todo.map((l) => l.body), s, ref, context);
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
            const lockKeep = locked.filter((k) => k in keep);
            if (lockKeep.length) msg.extra[ID].lock = lockKeep;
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

    // When only some lines are sent again (an edited message), the untouched lines around them go along
    // as <context>, two before and two after each, so the new lines fit the passage. Not translated.
    const CONTEXT_AROUND = 2;
    const CONTEXT_CHARS = 1200;
    function neighbours(lines, todo, cache) {
        const tr = lines.filter((l) => l.kind === 'tr');
        if (!todo.length || !tr.some((l) => l.key in cache)) return '';
        const send = new Set(todo.map((l) => l.key));
        const pick = new Set();
        tr.forEach((l, i) => {
            if (!send.has(l.key)) return;
            for (let j = Math.max(0, i - CONTEXT_AROUND); j <= Math.min(tr.length - 1, i + CONTEXT_AROUND); j++) {
                if (!send.has(tr[j].key)) pick.add(j);
            }
        });
        const out = [];
        let used = 0;
        for (const j of [...pick].sort((a, b) => a - b)) {
            const body = tr[j].body;
            if (used + body.length > CONTEXT_CHARS) break;
            out.push(body);
            used += body.length + 1;
        }
        return out.join('\n');
    }

    function applyFlip(id) {
        const el = mesEl(id);
        if (el) el.classList.toggle('rs-flip', flipped.has(Number(id)));
    }

    // The 📜 mark next to the name: accent color while the translation shows, dim on the original, blinking while working.
    function syncButton(id) {
        const el = mesEl(id);
        if (!el) return;
        const btn = el.querySelector('.rs-mark');
        if (btn) {
            const msg = ctx().chat?.[Number(id)];
            const working = busy.has(Number(id));
            const done = isTranslated(msg);
            btn.classList.toggle('rs-busy', working);
            btn.classList.toggle('rs-done', done && !flipped.has(Number(id)));
            btn.title = working ? '번역하는 중…' : done ? (flipped.has(Number(id)) ? '번역 보기' : '원문 보기') : '번역하기';
        }
        applyFlip(id);
    }

    // ---------- message buttons ----------
    const MARK_HTML = '<div class="rs-mark" role="button" tabindex="0" title="번역하기"><i class="fa-solid fa-scroll"></i></div>';
    const REDO_HTML = '<div class="mes_button rs-redo fa-solid fa-rotate" title="📜 처음부터 다시 번역"></div>';
    const FIX_HTML = '<div class="mes_button rs-fix fa-solid fa-pen-to-square" title="📜 번역 고치기"></div>';

    function addButtonsTo(root) {
        // 1.1.x put the 📜 button in the message button row, hidden behind … on phones
        root.querySelectorAll('.mes_buttons .rs-btn').forEach((b) => b.remove());
        if (!root.querySelector('.rs-mark')) {
            const name = root.querySelector('.ch_name .name_text') ?? root.querySelector('.name_text');
            if (name) name.insertAdjacentHTML('afterend', MARK_HTML);
            else root.querySelector('.mes_block')?.insertAdjacentHTML('afterbegin', MARK_HTML);
        }
        const extra = root.querySelector('.extraMesButtons');
        if (extra && !extra.querySelector('.rs-fix')) extra.insertAdjacentHTML('afterbegin', FIX_HTML);
        if (extra && !extra.querySelector('.rs-redo')) extra.insertAdjacentHTML('afterbegin', REDO_HTML);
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

    // Original <-> translation for the whole message, in any view. Untranslated: translate now.
    function toggleMessage(id) {
        const msg = ctx().chat?.[id];
        if (!canTranslate(msg) || busy.has(id)) return;
        if (isTranslated(msg)) {
            if (flipped.has(id)) flipped.delete(id);
            else flipped.add(id);
            syncButton(id);
        } else {
            flipped.delete(id);
            translateMessage(id);
        }
    }

    function onChatClick(ev) {
        const t = ev.target;
        if (!(t instanceof Element)) return;
        const hit = t.closest('.rs-mark, .rs-redo, .rs-fix');
        if (!hit) return;
        ev.stopPropagation();
        const id = Number(hit.closest('.mes')?.getAttribute('mesid'));
        if (Number.isNaN(id)) return;
        if (hit.classList.contains('rs-mark')) toggleMessage(id);
        else if (hit.classList.contains('rs-redo')) {
            flipped.delete(id);
            translateMessage(id, { force: true });
        } else fixTranslation(id);
    }

    function onChatKey(ev) {
        if ((ev.key === 'Enter' || ev.key === ' ') && ev.target instanceof Element && ev.target.classList.contains('rs-mark')) {
            ev.preventDefault();
            onChatClick(ev);
        }
    }

    // ---------- fixing a translation by hand ----------
    const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    // Each translated line in a box; changed lines are saved and locked so 🔄 does not replace them.
    async function fixTranslation(id) {
        const c = ctx();
        const msg = c.chat?.[id];
        const store = msg?.extra?.[ID];
        if (!isTranslated(msg) || !store?.c) {
            toastr.info('번역된 메시지에서만 고칠 수 있어요.', NAME);
            return;
        }
        const lines = parseLines(msg.mes, settings().target).filter((l) => l.kind === 'tr' && typeof store.c[l.key] === 'string');
        const seen = new Set();
        const rows = lines.filter((l) => !seen.has(l.key) && seen.add(l.key));
        const box = document.createElement('div');
        box.className = 'rs-pop rs-fixbox';
        box.innerHTML = `<h3 class="rs-pop-h">번역 고치기</h3><p class="rs-pop-sub">고친 줄은 다시 번역해도 그대로 남아요.</p>`
            + rows.map((l) => `<label class="rs-fixrow"><small>${esc(l.body)}</small>`
                + `<textarea class="text_pole" rows="2" data-key="${l.key}">${esc(store.c[l.key])}</textarea></label>`).join('');
        box.querySelectorAll('textarea').forEach((ta) => {
            growRows(ta);
            ta.addEventListener('input', () => growRows(ta));
            ta.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.stopPropagation(); });
        });
        const ok = await showPopup(box, { okButton: '저장', cancelButton: '취소', wide: true });
        if (ok !== c.POPUP_RESULT?.AFFIRMATIVE && ok !== true && ok !== 1) return;
        const changed = [];
        box.querySelectorAll('textarea').forEach((ta) => {
            const v = ta.value.replace(/\s*\n\s*/g, ' ').trim();
            const old = store.c[ta.dataset.key];
            if (v && v !== old) changed.push([ta.dataset.key, old, v]);
        });
        if (!changed.length) return;
        if (c.chat?.[id] !== msg) return;
        for (const [key, , v] of changed) store.c[key] = v;
        store.lock = [...new Set([...(store.lock ?? []), ...changed.map(([k]) => k)])];
        rebuild(id, msg);
        await c.saveChat();
        toastr.success(`${changed.length}줄을 고쳤어요. 다시 번역해도 그대로 남아요.`, NAME);
        await offerTerm(changed);
    }

    // "미나가 웃었다" -> "민아가 웃었다" gives ["미나", "민아"]: the changed word, without a shared ending.
    function changedWord(a, b) {
        let i = 0;
        while (i < a.length && i < b.length && a[i] === b[i]) i++;
        let j = 0;
        while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
        const edge = /[\s.,!?;:'"“”‘’()\[\]「」『』…~\-]/;
        while (i > 0 && !edge.test(a[i - 1])) i--;
        let ea = a.length - j;
        let eb = b.length - j;
        while (ea < a.length && !edge.test(a[ea])) ea++;
        while (eb < b.length && !edge.test(b[eb])) eb++;
        let o = a.slice(i, ea);
        let n = b.slice(i, eb);
        let k = 0;
        while (k < o.length - 1 && k < n.length - 1 && o[o.length - 1 - k] === n[n.length - 1 - k]) k++;
        if (k) { o = o.slice(0, -k); n = n.slice(0, -k); }
        return [o.trim(), n.trim()];
    }

    const looksLikeTerm = (t) => t.length >= 1 && t.length <= 20 && t.split(/\s+/).length <= 3 && !/[.,!?;:。、！？…"“”]/.test(t);

    // Once per save: when the fix looks like a name or term, offer to put it in the prompt's glossary.
    async function offerTerm(changed) {
        for (const [, old, now] of changed) {
            const [o, n] = changedWord(String(old), now);
            if (!o || !n || o === n || !looksLikeTerm(o) || !looksLikeTerm(n)) continue;
            const known = [...currentGlossaryAll()].find(([, v]) => v.toLowerCase() === o.toLowerCase());
            const p = inUsePreset();
            const src = await askName(`용어집에 넣을까요? '${o}' → '${n}'`, known?.[0] ?? '', `'${p.name}' 프롬프트 용어집에 넣어요. 원문 표기를 확인해 주세요.`);
            const key = String(src ?? '').trim();
            if (!key) return;
            const map = parseGlossary(p.glossary);
            for (const k of [...map.keys()]) if (k.toLowerCase() === key.toLowerCase()) map.delete(k);
            map.set(key, n);
            savePreset({ glossary: [...map].map(([k, v]) => `${k} = ${v}`).join('\n') }, p);
            // the typed entry wins anyway; drop the collected one so the two lists agree
            const auto = parseGlossary(chatMeta().autoGlossary);
            if ([...auto.keys()].some((k) => k.toLowerCase() === key.toLowerCase())) {
                setChatMeta({ autoGlossary: [...auto].filter(([k]) => k.toLowerCase() !== key.toLowerCase()).map(([k, v]) => `${k} = ${v}`).join('\n') });
            }
            syncPanel();
            toastr.success(`용어집에 넣었어요: ${key} → ${n}`, NAME);
            return;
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
        // messages saved with another view (or a 1.1.x view) are drawn again from their cache
        rebuildAll().catch((e) => console.error(`[${ID}] rebuild`, e));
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

    // ---------- my own message: Korean -> the chat's language (wand menu, off by default) ----------
    const MINE_LANGS = { en: 'English', ja: 'Japanese', zh: 'Chinese', ru: 'Russian' };

    function minePrompt(langName, glossary) {
        const parts = [
            `Translate the user's own roleplay message into ${langName}, to be sent in a story written in ${langName}.`,
            'Keep the meaning, tone and register; write it the way a native writer of that story would. Keep Markdown, *actions*, quotation marks, HTML tags and {{macros}}.',
            'Reply with the translation only: no notes, no quotes around it.',
        ];
        if (glossary.size) {
            parts.push('Glossary (use these):');
            for (const [src, dst] of glossary) parts.push(`- ${src} => ${dst}`);
        }
        return parts.join('\n');
    }

    let mineBusy = false;
    async function translateMine() {
        const s = settings();
        const c = ctx();
        const box = document.getElementById('send_textarea');
        const text = String(box?.value ?? '').trim();
        if (!box || !text) {
            toastr.info('입력창에 번역할 글을 먼저 써 주세요.', NAME);
            return;
        }
        if (!s.profile) {
            toastr.warning('📜 로제타 설정에서 번역 모델(연결 프로필)을 먼저 골라 주세요.', NAME);
            return;
        }
        const bot = lastBotMessage();
        const lang = MINE_LANGS[detectLang(bot?.mes ?? '')];
        if (!lang) {
            toastr.info('직전 AI 답이 한국어이거나 없어서, 어느 말로 바꿀지 모르겠어요.', NAME);
            return;
        }
        if (mineBusy) return;
        mineBusy = true;
        syncWand();
        try {
            // the glossary the other way round: Korean form -> source spelling
            const back = new Map([...currentGlossary(bot.mes)].map(([k, v]) => [v, k]));
            const messages = [
                { role: 'system', content: minePrompt(lang, pickGlossary(back, text)) },
                { role: 'user', content: text },
            ];
            const res = await c.ConnectionManagerRequestService.sendRequest(
                s.profile, messages, Number(s.maxTokens) || DEFAULTS.maxTokens,
                { includePreset: false, includeInstruct: false }, { temperature: 0.3 },
            );
            countTokens(messages, res);
            const out = String((typeof res === 'string' ? res : res?.content) ?? '')
                .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '').trim();
            if (!out) throw new Error('빈 답이 왔어요');
            if (String(box.value).trim() !== text) return; // the reader kept typing; don't overwrite
            box.value = out;
            box.dispatchEvent(new Event('input', { bubbles: true }));
            toastr.success(`${lang === 'English' ? '영어' : lang === 'Japanese' ? '일본어' : lang === 'Chinese' ? '중국어' : '러시아어'}로 바꿨어요. 보내기는 직접 눌러 주세요.`, NAME);
        } catch (e) {
            console.error(`[${ID}] my message`, e);
            toastr.error(`내 글을 번역하지 못했어요: ${errorText(e)}`, NAME);
        } finally {
            mineBusy = false;
            syncWand();
        }
    }

    // ---------- wand menu (input bar) ----------
    function wandHtml() {
        return `<div id="${ID}_wand_container" class="extension_container">`
            + `<div id="${ID}_wand_toggle" class="list-group-item flex-container flexGap5" title="번역 켜고 끄기"><div class="extensionsMenuExtensionButton rs-wand-orb fa-solid fa-scroll"></div><span></span></div>`
            + `<div id="${ID}_wand_view" class="list-group-item flex-container flexGap5" title="누를 때마다 다음 보기 방식으로 바뀌어요"><div class="extensionsMenuExtensionButton fa-solid fa-eye"></div><span></span></div>`
            + `<div id="${ID}_wand_mine" class="list-group-item flex-container flexGap5" title="입력창의 한국어를 지금 채팅의 원문 언어로 바꿔요"><div class="extensionsMenuExtensionButton fa-solid fa-language"></div><span>내 글 번역</span></div>`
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
            document.getElementById(`${ID}_wand_mine`).addEventListener('click', () => translateMine());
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
        const mine = box.querySelector(`#${ID}_wand_mine`);
        mine.style.display = s.mineOn && s.enabled ? '' : 'none';
        mine.querySelector('span').textContent = mineBusy ? '내 글 번역 중…' : '내 글 번역';
    }

    // Shared by the settings panel, the wand menu and /rosetta.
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
        applyBodyClasses();
        syncViewUI();
        await rebuildAll();
    }

    // ---------- slash command ----------
    const VIEW_WORDS = { 원문병기: 1, 번역문: 2, 대사병기: 3, 1: 1, 2: 2, 3: 3 };
    const HELP = [
        '/rosetta — 이 도움말',
        '/rosetta on, /rosetta off — 켜고 끄기',
        '/rosetta last — 마지막 AI 답 번역 (번역돼 있으면 원문 ↔ 번역)',
        '/rosetta view 원문병기|번역문|대사병기 — 보기 방식 바꾸기',
    ];

    async function onSlash(_args, value) {
        const words = String(value ?? '').trim().split(/\s+/).filter(Boolean);
        const cmd = (words[0] ?? '').toLowerCase();
        if (cmd === 'on' || cmd === 'off') {
            setEnabled(cmd === 'on');
            toastr.info(cmd === 'on' ? '로제타를 켰어요.' : '로제타를 껐어요.', NAME);
            return '';
        }
        if (cmd === 'last') {
            const chat = ctx().chat ?? [];
            let id = chat.length - 1;
            while (id >= 0 && !canTranslate(chat[id])) id--;
            if (id < 0) toastr.info('번역할 AI 답이 없어요.', NAME);
            else if (!isTranslated(chat[id])) await translateMessage(id);
            else toggleMessage(id);
            return '';
        }
        if (cmd === 'view') {
            const v = VIEW_WORDS[words.slice(1).join('')];
            if (!v) {
                toastr.warning('보기 방식은 원문병기, 번역문, 대사병기 중에 골라 주세요.', NAME);
                return '';
            }
            await setView(v);
            toastr.info(`보기: ${VIEWS.find(([n]) => n === v)[1]}`, NAME);
            return '';
        }
        toastr.info(HELP.join('<br>'), NAME, { escapeHtml: false, timeOut: 10000 });
        return HELP.join('\n');
    }

    function registerSlash() {
        const c = ctx();
        const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE } = c;
        if (!SlashCommandParser?.addCommandObject || !SlashCommand?.fromProps) return;
        try {
            SlashCommandParser.addCommandObject(SlashCommand.fromProps({
                name: ID,
                callback: onSlash,
                returns: 'nothing, or this help as text',
                unnamedArgumentList: [SlashCommandArgument.fromProps({
                    description: 'on | off | last | view 원문병기|번역문|대사병기',
                    typeList: [ARGUMENT_TYPE.STRING],
                    isRequired: false,
                })],
                helpString: `<div>📜 로제타</div><ul>${HELP.map((h) => `<li><code>${esc(h.split(' — ')[0])}</code> ${esc(h.split(' — ')[1])}</li>`).join('')}</ul>`,
            }));
        } catch (e) {
            console.warn(`[${ID}] slash command not registered`, e);
        }
    }

    // ---------- settings panel: one screen, no tabs ----------
    function applyBodyClasses() {
        const s = settings();
        const b = document.body;
        for (const [v] of VIEWS) b.classList.toggle(`rs-view-${v}`, Number(s.view) === v);
        b.classList.toggle('rs-off', !s.enabled);
        syncWand();
    }

    const escAttr = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

    function rowHtml(kind, k = '', v = '', auto = false) {
        return `<div class="rs-pair${auto ? ' rs-auto' : ''}" data-auto="${auto ? 1 : 0}">`
            + `<input class="text_pole rs-k" value="${escAttr(k)}" placeholder="원문">`
            + '<span class="rs-arrow">→</span>'
            + `<input class="text_pole rs-v" value="${escAttr(v)}" placeholder="번역">`
            + '<button type="button" class="rs-x" title="지우기"><i class="fa-solid fa-xmark"></i></button></div>';
    }

    function voiceRowHtml(name = '', level = '', note = '', rel = '') {
        return '<div class="rs-pair rs-voice" data-auto="0">'
            + `<input class="text_pole rs-k" value="${escAttr(name)}" placeholder="이름 (별명은 쉼표로)">`
            + `<input class="text_pole rs-l" value="${escAttr(level)}" placeholder="기본 말투 (banmal)">`
            + '<button type="button" class="rs-x" title="지우기"><i class="fa-solid fa-xmark"></i></button>'
            + `<input class="text_pole rs-v" value="${escAttr(note)}" placeholder="말버릇 (대사할 때만 보내요)">`
            + `<input class="text_pole rs-r" value="${escAttr(rel)}" placeholder="관계 (to 미나: banmal, to 사장: hasipsio-che)">`
            + '</div>';
    }

    function listHtml(where, kind, pid = '') {
        return `<div class="rs-list" data-scope="${where}" data-kind="${kind}"${pid ? ` data-pid="${escAttr(pid)}"` : ''}></div>`
            + `<button type="button" class="menu_button rs-add" data-scope="${where}" data-kind="${kind}"><i class="fa-solid fa-plus"></i><span>추가</span></button>`;
    }

    const listPreset = (list) => presets().find((p) => p.id === list?.dataset.pid) ?? inUsePreset();

    // Draws the rows of one list (in an open popup) from storage; skipped while the reader is typing in it.
    function renderRows(where, kind, force = false, root = document) {
        const list = root.querySelector(`.rs-list[data-scope="${where}"][data-kind="${kind}"]`);
        if (!list || (!force && list.contains(document.activeElement))) {
            syncPanel();
            return;
        }
        if (kind === 'voice') {
            list.innerHTML = getVoices().map((v) => voiceRowHtml(v.name, v.level, v.note, v.rel)).join('');
        } else {
            const map = parseGlossary(where === 'preset' ? listPreset(list).glossary : chatMeta().autoGlossary);
            list.innerHTML = [...map].map(([k, v]) => rowHtml('glossary', k, v)).join('');
        }
        syncPanel();
    }

    function readRows(list) {
        return [...list.querySelectorAll('.rs-pair')].map((r) => ({
            k: r.querySelector('.rs-k').value.trim(),
            v: r.querySelector('.rs-v').value.trim(),
            l: r.querySelector('.rs-l')?.value.trim() ?? '',
            r: r.querySelector('.rs-r')?.value.trim() ?? '',
        }));
    }

    // Saves one list back to storage. Deleted collected rows are remembered so they are not collected again.
    async function saveRows(list) {
        const { scope, kind } = list.dataset;
        const rows = readRows(list).filter((r) => r.k);
        const line = (r) => `${r.k} = ${r.v}`;
        if (kind === 'voice') {
            const before = getVoices().flatMap((v) => nameKeys(v.name));
            const voices = rows.map((r) => ({ name: r.k, level: r.l, note: r.v, rel: r.r }));
            const now = new Set(voices.flatMap((v) => nameKeys(v.name)).map((k) => k.toLowerCase()));
            const gone = before.filter((k) => !now.has(k.toLowerCase()));
            setChatMeta({ voices, voiceSkip: [...new Set([...(chatMeta().voiceSkip ?? []), ...gone])].slice(-300) });
        } else if (scope === 'preset') {
            savePreset({ glossary: rows.filter((r) => r.v).map(line).join('\n') }, listPreset(list));
        } else {
            const before = [...parseGlossary(chatMeta().autoGlossary).keys()];
            const auto = rows.filter((r) => r.v);
            const now = new Set(auto.map((r) => r.k.toLowerCase()));
            const gone = before.filter((k) => !now.has(k.toLowerCase()));
            setChatMeta({
                autoGlossary: auto.map(line).join('\n'),
                autoSkip: [...new Set([...(chatMeta().autoSkip ?? []), ...gone])].slice(-500),
            });
        }
        syncPanel();
    }

    // Typing, deleting and adding rows in any list inside root.
    function bindRows(root) {
        const timers = new WeakMap();
        const save = (list) => saveRows(list).catch((er) => console.error(`[${ID}] save rows`, er));
        root.addEventListener('input', (e) => {
            const list = e.target.closest('.rs-list');
            if (!list) return;
            clearTimeout(timers.get(list));
            timers.set(list, setTimeout(() => save(list), 500));
        });
        root.addEventListener('click', (e) => {
            const x = e.target.closest('.rs-x');
            if (x) {
                const list = x.closest('.rs-list');
                x.closest('.rs-pair').remove();
                clearTimeout(timers.get(list));
                save(list);
                return;
            }
            const add = e.target.closest('.rs-add');
            if (add) {
                const list = root.querySelector(`.rs-list[data-scope="${add.dataset.scope}"][data-kind="${add.dataset.kind}"]`);
                list.insertAdjacentHTML('beforeend', add.dataset.kind === 'voice' ? voiceRowHtml() : rowHtml(add.dataset.kind));
                list.lastElementChild.querySelector('.rs-k').focus();
            }
        });
    }

    // One row: name (+ small line) on the left; value, switch or › on the right.
    function switchHtml(key, label, sub = '') {
        return `<label class="rs-line rs-switch" for="${ID}_${key}">`
            + `<span class="rs-lab">${label}${sub ? `<small>${sub}</small>` : ''}</span>`
            + `<input id="${ID}_${key}" type="checkbox" class="rs-sw"></label>`;
    }

    function navHtml(open, label, sub = '') {
        return `<button type="button" class="rs-line rs-nav" data-open="${open}">`
            + `<span class="rs-lab">${label}<small id="${ID}_${open}_sub">${sub}</small></span>`
            + `<span class="rs-val" id="${ID}_${open}_val"></span><i class="rs-chev fa-solid fa-chevron-right"></i></button>`;
    }

    // Example for the 보기 chips: what one line of a reply looks like in each view.
    const SAMPLE = {
        o1: 'She looked up from the map.',
        t1: '미나가 지도에서 고개를 들었다.',
        o2: '"Are you coming or not?"',
        t2: '"올 거야, 말 거야?"',
    };

    function sampleHtml(v) {
        const line = (o, t) => {
            if (v === 1) return `<p><span>${t}</span><span class="rs-s-o">${o}</span></p>`;
            if (v === 3 && o.startsWith('"')) return `<p><span>${t}</span> <span class="rs-s-q">${o}</span></p>`;
            return `<p><span>${t}</span></p>`;
        };
        const note = v === 2 ? '<p class="rs-s-note"><i class="fa-solid fa-scroll"></i> 를 누르면 원문</p>' : '';
        return line(SAMPLE.o1, SAMPLE.t1) + line(SAMPLE.o2, SAMPLE.t2) + note;
    }

    function panelHtml() {
        const langOpts = Object.entries(LANGS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
        const chips = VIEWS.map(([v, title]) => `<button type="button" class="rs-chip" role="radio" data-view="${v}">${title}</button>`).join('');
        return `
        <div id="${ID}_settings" class="extension_settings rs-panel">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b class="rs-title">${NAME}<small id="${ID}_version" class="rs-version"></small></b>
                    <label class="rs-head-sw" for="${ID}_enabled" title="로제타 켜기">
                        <input id="${ID}_enabled" type="checkbox" class="rs-sw" aria-label="로제타 켜기">
                    </label>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content rs-body">
                    <section class="rs-sec">
                        <div class="rs-sec-h">번역</div>
                        <div class="rs-group">
                            <div class="rs-line">
                                <label class="rs-lab" for="${ID}_profile" title="맨 위 🔌 화면에서 만든 연결 프로필 중에 골라요">번역 모델</label>
                                <div class="rs-ctl">
                                    <select id="${ID}_profile" class="text_pole"></select>
                                    <small id="${ID}_profile_note" class="rs-hint rs-warn"></small>
                                </div>
                            </div>
                            <div class="rs-line">
                                <label class="rs-lab" for="${ID}_target">이 언어로</label>
                                <select id="${ID}_target" class="text_pole">${langOpts}</select>
                            </div>
                            ${switchHtml('auto', '자동 번역', '끄면 메시지의 📜를 눌렀을 때만')}
                        </div>
                    </section>

                    <section class="rs-sec">
                        <div class="rs-sec-h">보기</div>
                        <div class="rs-group rs-viewbox">
                            <div class="rs-chips" role="radiogroup" aria-label="보기 방식">${chips}</div>
                            <div id="${ID}_sample" class="rs-sample" aria-live="polite"></div>
                        </div>
                    </section>

                    <section class="rs-sec">
                        <div class="rs-sec-h">글맛</div>
                        <div class="rs-group">
                            ${navHtml('prompt', '프롬프트', '원문 언어에 맞춰 자동으로 골라요')}
                            ${navHtml('gloss', '용어집', '원문 → 번역 짝')}
                            ${navHtml('style', '문체', '')}
                        </div>
                    </section>

                    <section class="rs-sec">
                        <div class="rs-sec-h">이 채팅 · 알아서 모은 것</div>
                        <div class="rs-group">
                            ${navHtml('auto_terms', '모은 용어', '번역하다 나온 이름과 용어')}
                            ${navHtml('voices', '인물 말투', '봇 카드·로어북에서 읽은 말투와 관계')}
                            <div class="rs-line rs-info">
                                <span class="rs-lab">번역에 쓴 토큰<small>카드 읽기와 내 글 번역 포함</small></span>
                                <span class="rs-val" id="${ID}_tokens_val"></span>
                            </div>
                        </div>
                        <div class="rs-actions">
                            <button type="button" id="${ID}_redraw" class="menu_button">보기 다시 적용</button>
                            <button type="button" id="${ID}_clear" class="menu_button rs-danger">번역 지우기</button>
                        </div>
                    </section>

                    <details class="rs-more">
                        <summary>더보기 · 고급 설정</summary>
                        <div class="rs-group">
                            ${switchHtml('aon', '용어 자동 모으기', '번역하다 나온 이름을 이 채팅에 모아요')}
                            ${switchHtml('ron', '인물 말투 맞추기', '채팅마다 처음 한 번 카드를 읽어요')}
                            ${switchHtml('menu', '마법봉 메뉴에 보이기', '입력창 왼쪽 메뉴에서 켜고 끄기')}
                            ${switchHtml('mine', '내 글 번역', '마법봉 메뉴에서 입력창 글을 원문 언어로. 짧은 글 한 번에 약 100~200토큰')}
                        </div>
                        <div class="rs-field">
                            <div class="rs-line rs-line-plain">
                                <label class="rs-lab" for="${ID}_preset">번역 지시문</label>
                                <div class="rs-row">
                                    <select id="${ID}_preset" class="text_pole">
                                        <option value="full">촘촘하게 (권장)</option>
                                        <option value="short">짧게 (토큰 아끼기)</option>
                                        <option value="custom">직접 쓰기</option>
                                    </select>
                                    <button type="button" id="${ID}_guide_reset" class="menu_button">되돌리기</button>
                                </div>
                            </div>
                            <textarea id="${ID}_guide" class="text_pole rs-mono" rows="6"></textarea>
                            <small class="rs-hint">번역할 때마다 같이 보내는 영어 지시예요. 고치면 '직접 쓰기'로 바뀌어요.</small>
                        </div>
                        <div class="rs-line rs-line-plain">
                            <label class="rs-lab" for="${ID}_max">최대 길이 (토큰)</label>
                            <input id="${ID}_max" type="number" class="text_pole" min="256" max="32000" step="256">
                        </div>
                    </details>
                </div>
            </div>
        </div>`;
    }

    function $id(suffix) {
        return document.getElementById(`${ID}_${suffix}`);
    }

    const setText = (suffix, text) => {
        const el = $id(suffix);
        if (el) el.textContent = text;
    };

    // Values on the right of each row; cheap, so called after anything changes.
    function syncPanel() {
        const s = settings();
        if (!$id('settings')) return;
        const p = inUsePreset();
        setText('prompt_val', p.name);
        setText('prompt_sub', s.presetAuto ? '원문 언어에 맞춰 자동으로 골라요' : '언제나 이 프롬프트를 써요');
        const g = parseGlossary(p.glossary).size;
        setText('gloss_val', s.glossaryOn ? `${g}개` : '꺼짐');
        const style = String(p.style ?? '').trim().split('\n')[0];
        setText('style_sub', style ? clip(style, 40) : '비어 있어요');
        setText('style_val', s.styleOn ? '' : '꺼짐');
        syncChatRows();
    }

    function syncChatRows() {
        if (!$id('settings')) return;
        const s = settings();
        const terms = parseGlossary(chatMeta().autoGlossary).size;
        setText('auto_terms_val', s.autoGlossary || terms ? `${terms}개` : '꺼짐');
        const n = getVoices().length;
        setText('voices_val', s.refOn || n ? `${n}명` : '꺼짐');
        setText('tokens_val', tokenText());
    }

    function syncViewUI() {
        const v = Number(settings().view);
        document.querySelectorAll(`#${ID}_settings .rs-chip`).forEach((b) => {
            const on = Number(b.dataset.view) === v;
            b.classList.toggle('rs-on', on);
            b.setAttribute('aria-checked', String(on));
        });
        const sample = $id('sample');
        if (sample) sample.innerHTML = sampleHtml(v);
    }

    function refreshScopeUI() {
        // Each part on its own, so one bad value can't leave the rest stale.
        const safe = (fn) => { try { fn(); } catch (e) { console.error(`[${ID}] panel refresh`, e); } };
        safe(syncPanel);
        safe(() => renderRows('chat', 'glossary'));
        safe(() => renderRows('chat', 'voice'));
        safe(() => renderRows('preset', 'glossary'));
    }

    // Grows a text box with its lines (2 to 8), since themes pin textarea heights.
    function growRows(ta) {
        const lines = String(ta.value).split('\n').length + (ta.value.length > 60 ? 1 : 0);
        ta.rows = Math.max(2, Math.min(8, lines));
    }

    async function askName(title, value, text = '') {
        const c = ctx();
        try {
            if (c.Popup?.show?.input) return await c.Popup.show.input(title, text, value);
        } catch (e) { console.warn(`[${ID}] name popup`, e); }
        return window.prompt(text ? `${title}\n${text}` : title, value);
    }

    async function askYes(title, text) {
        const c = ctx();
        if (c.Popup?.show?.confirm) return (await c.Popup.show.confirm(title, text)) === (c.POPUP_RESULT?.AFFIRMATIVE ?? 1);
        return window.confirm(`${title}\n${text}`);
    }

    // SillyTavern popup with our own content; resolves when it closes.
    async function showPopup(el, opts = {}) {
        const c = ctx();
        if (typeof c.Popup === 'function' && c.POPUP_TYPE) {
            const popup = new c.Popup(el, c.POPUP_TYPE.TEXT, '', { okButton: '닫기', allowVerticalScrolling: true, ...opts });
            return popup.show();
        }
        console.warn(`[${ID}] no Popup in this SillyTavern`);
        return null;
    }

    function popupBox(title, sub = '') {
        const box = document.createElement('div');
        box.className = 'rs-pop';
        box.innerHTML = `<h3 class="rs-pop-h">${title}</h3>${sub ? `<p class="rs-pop-sub">${sub}</p>` : ''}`;
        return box;
    }

    function bindSwitch(root, key, prop, after) {
        const el = root.querySelector(`#${ID}_${key}`);
        if (!el) return;
        el.checked = !!settings()[prop];
        el.addEventListener('change', () => {
            settings()[prop] = el.checked;
            saveSettings();
            after?.();
            syncPanel();
        });
    }

    function styleBox(p) {
        return `<div class="rs-field"><label class="rs-lab" for="${ID}_style_text">문체 메모</label>`
            + `<textarea id="${ID}_style_text" class="text_pole rs-grow" rows="3" placeholder="예) 대사는 반말, 서술은 담담하게&#10;엔터로 줄을 바꿀 수 있어요">${esc(p.style ?? '')}</textarea>`
            + '<small class="rs-hint">번역할 때 같이 보내요. 한국어로 써도 돼요.</small></div>';
    }

    // The preset is fixed when the box is drawn, so switching presets never saves into the wrong one.
    function bindStyleBox(root, preset) {
        const ta = root.querySelector(`#${ID}_style_text`);
        if (!ta) return;
        let timer = null;
        growRows(ta);
        ta.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.stopPropagation(); });
        ta.addEventListener('input', () => {
            growRows(ta);
            clearTimeout(timer);
            timer = setTimeout(() => { savePreset({ style: ta.value.trim() }, preset); syncPanel(); }, 400);
        });
        return () => { clearTimeout(timer); savePreset({ style: ta.value.trim() }, preset); };
    }

    // 프롬프트: pick, add, rename, delete; language, style and glossary of the picked one.
    async function openPrompt() {
        const s = settings();
        let cur = inUsePreset();
        const box = popupBox('프롬프트', '원문 언어마다 용어집과 문체를 따로 둘 수 있어요.');
        box.insertAdjacentHTML('beforeend', `
            <div class="rs-group">${switchHtml('pauto', '원문 언어로 자동 고르기', '맞는 언어가 없으면 모든 언어용을 써요')}</div>
            <div class="rs-field">
                <label class="rs-lab" for="${ID}_pp_pick">고칠 프롬프트</label>
                <select id="${ID}_pp_pick" class="text_pole"></select>
                <div class="rs-textbtns">
                    <button type="button" class="menu_button" data-act="add">새로 만들기</button>
                    <button type="button" class="menu_button" data-act="ren">이름 바꾸기</button>
                    <button type="button" class="menu_button rs-danger" data-act="del">지우기</button>
                </div>
                <small id="${ID}_pp_now" class="rs-hint"></small>
            </div>
            <div class="rs-group">
                <div class="rs-line">
                    <label class="rs-lab" for="${ID}_pp_lang">원문 언어</label>
                    <select id="${ID}_pp_lang" class="text_pole">${PRESET_LANGS.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select>
                </div>
            </div>
            <div class="rs-style-slot"></div>
            <div class="rs-field"><span class="rs-lab">용어집 <small>원문 → 번역 한 줄씩</small></span><div class="rs-gloss-slot"></div></div>`);
        const pick = box.querySelector(`#${ID}_pp_pick`);
        const lang = box.querySelector(`#${ID}_pp_lang`);
        let flushStyle = null;
        const draw = () => {
            flushStyle?.();
            const list = presets();
            pick.innerHTML = list.map((p) => `<option value="${escAttr(p.id)}">${escAttr(p.name)} · ${langLabel(p.lang)}</option>`).join('');
            pick.value = cur.id;
            lang.value = PRESET_LANGS.some(([v]) => v === cur.lang) ? cur.lang : 'any';
            box.querySelector('[data-act="del"]').disabled = list.length < 2;
            box.querySelector('.rs-style-slot').innerHTML = styleBox(cur);
            flushStyle = bindStyleBox(box, cur);
            box.querySelector('.rs-gloss-slot').innerHTML = listHtml('preset', 'glossary', cur.id);
            renderRows('preset', 'glossary', true, box);
            const now = box.querySelector(`#${ID}_pp_now`);
            const msg = lastBotMessage();
            if (!s.presetAuto) now.textContent = `자동 고르기가 꺼져 있어서 '${shownPreset().name}' 프롬프트만 써요.`;
            else if (msg?.mes) now.textContent = `지금 채팅은 ${langLabel(detectLang(msg.mes))} 글이라 '${inUsePreset().name}' 프롬프트를 써요.`;
            else now.textContent = '';
        };
        bindSwitch(box, 'pauto', 'presetAuto', () => draw());
        pick.addEventListener('change', () => {
            cur = presets().find((p) => p.id === pick.value) ?? cur;
            s.presetId = cur.id;
            saveSettings();
            draw();
            syncPanel();
        });
        lang.addEventListener('change', () => { savePreset({ lang: lang.value }, cur); draw(); syncPanel(); });
        box.addEventListener('click', async (e) => {
            const act = e.target.closest('[data-act]')?.dataset.act;
            if (!act) return;
            if (act === 'add') {
                const name = String(await askName('새 프롬프트 이름', `프롬프트 ${presets().length + 1}`) ?? '').trim();
                if (!name) return;
                cur = { id: `p${Date.now().toString(36)}`, name: name.slice(0, 30), lang: 'any', glossary: '', style: '' };
                presets().push(cur);
                s.presetId = cur.id;
                saveSettings();
            } else if (act === 'ren') {
                const name = String(await askName('프롬프트 이름', cur.name) ?? '').trim();
                if (!name) return;
                savePreset({ name: name.slice(0, 30) }, cur);
            } else if (act === 'del') {
                const list = presets();
                if (list.length < 2 || !(await askYes(`'${cur.name}' 프롬프트를 지울까요?`, '용어집과 문체도 같이 지워져요.'))) return;
                s.presets = list.filter((p) => p !== cur);
                cur = s.presets[0];
                s.presetId = cur.id;
                saveSettings();
            }
            draw();
            syncPanel();
        });
        bindRows(box);
        draw();
        await showPopup(box);
        flushStyle?.();
        syncPanel();
    }

    async function openGloss() {
        const p = inUsePreset();
        const box = popupBox('용어집', `'${escAttr(p.name)}' 프롬프트 용어집이에요. 원문 → 번역 한 줄씩 적어 두면 늘 그렇게 번역해요.`);
        box.insertAdjacentHTML('beforeend', `<div class="rs-group">${switchHtml('gon', '용어집 쓰기')}</div>${listHtml('preset', 'glossary', p.id)}`
            + '<small class="rs-hint">번역하다 나온 이름은 \'모은 용어\'에 알아서 모여요. 겹치면 여기 적은 게 이겨요.</small>');
        bindSwitch(box, 'gon', 'glossaryOn');
        bindRows(box);
        renderRows('preset', 'glossary', true, box);
        await showPopup(box);
        syncPanel();
    }

    async function openStyle() {
        const p = inUsePreset();
        const box = popupBox('문체', `'${escAttr(p.name)}' 프롬프트 문체예요. 다른 프롬프트는 '프롬프트'에서 고쳐요.`);
        box.insertAdjacentHTML('beforeend', `<div class="rs-group">${switchHtml('son', '문체 메모 쓰기')}</div>${styleBox(p)}`);
        bindSwitch(box, 'son', 'styleOn');
        const flush = bindStyleBox(box, p);
        await showPopup(box);
        flush?.();
        syncPanel();
    }

    async function openAutoTerms() {
        const box = popupBox('모은 용어', '이 채팅에서 번역하다 알아서 모은 이름과 용어예요. 틀린 것만 고치면 돼요. 지운 건 다시 안 모아요.');
        // collected only: no add button here (typed terms belong in 용어집)
        box.insertAdjacentHTML('beforeend', '<div class="rs-list" data-scope="chat" data-kind="glossary"></div>');
        bindRows(box);
        renderRows('chat', 'glossary', true, box);
        await showPopup(box);
        syncPanel();
    }

    async function openVoices() {
        const s = settings();
        const box = popupBox('인물 말투', s.refOn
            ? '알아서 채워져요. 틀린 것만 고치면 돼요. 관계는 그 글에 둘 다 나올 때만 보내요. 지운 인물은 다시 안 모아요.'
            : '더보기에서 \'인물 말투 맞추기\'가 꺼져 있어서 지금은 안 보내요.');
        box.insertAdjacentHTML('beforeend', `<div class="rs-list" data-scope="chat" data-kind="voice"></div>
            <div class="rs-textbtns">
                <button type="button" class="menu_button rs-add" data-scope="chat" data-kind="voice"><i class="fa-solid fa-plus"></i><span>추가</span></button>
                <button type="button" id="${ID}_voice_make" class="menu_button" title="봇 카드·로어북을 다시 읽고 빠진 인물과 용어 채우기">카드 다시 읽기</button>
            </div>`);
        bindRows(box);
        box.querySelector(`#${ID}_voice_make`).addEventListener('click', async (e) => {
            if (!s.profile) {
                toastr.warning('번역 모델(연결 프로필)을 먼저 골라 주세요.', NAME);
                return;
            }
            e.currentTarget.disabled = true;
            const got = await ensureVoice(lastBotMessage(), s, { force: true, quiet: false });
            e.currentTarget.disabled = false;
            if (got) {
                renderRows('chat', 'voice', true, box);
                toastr.success(`카드를 다시 읽었어요. 새 인물 ${got.voices}명, 새 용어 ${got.terms}개를 더했어요.`, NAME);
            }
        });
        renderRows('chat', 'voice', true, box);
        await showPopup(box, { wide: true });
        syncPanel();
    }

    const OPENERS = { prompt: openPrompt, gloss: openGloss, style: openStyle, auto_terms: openAutoTerms, voices: openVoices };

    function bindPanel() {
        const s = settings();
        const root = $id('settings');

        // the on/off switch sits in the drawer header: keep its click from folding the drawer
        const head = root.querySelector('.rs-head-sw');
        head.addEventListener('click', (e) => e.stopPropagation());
        const en = $id('enabled');
        en.checked = !!s.enabled;
        en.addEventListener('change', () => setEnabled(en.checked));

        const target = $id('target');
        target.value = LANGS[s.target] ? s.target : 'ko';
        target.addEventListener('change', () => { s.target = target.value; saveSettings(); });

        const auto = $id('auto');
        auto.checked = s.when === 'auto';
        auto.addEventListener('change', () => { s.when = auto.checked ? 'auto' : 'button'; saveSettings(); });

        root.querySelectorAll('.rs-chip').forEach((b) => b.addEventListener('click', () => setView(Number(b.dataset.view))));
        syncViewUI();

        root.querySelectorAll('.rs-nav').forEach((b) => b.addEventListener('click', () => {
            OPENERS[b.dataset.open]?.().catch((e) => console.error(`[${ID}] popup`, e));
        }));

        bindSwitch(root, 'aon', 'autoGlossary');
        bindSwitch(root, 'ron', 'refOn');
        bindSwitch(root, 'menu', 'menuOn', syncWand);
        bindSwitch(root, 'mine', 'mineOn', syncWand);

        const max = $id('max');
        max.value = s.maxTokens;
        max.addEventListener('change', () => {
            const n = Math.round(Number(max.value));
            s.maxTokens = Number.isFinite(n) && n >= 256 ? n : DEFAULTS.maxTokens;
            max.value = s.maxTokens;
            saveSettings();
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
        guide.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.stopPropagation(); });
        $id('guide_reset').addEventListener('click', () => {
            s.guidePreset = 'full';
            saveSettings();
            showGuide();
        });

        // Opening the drawer also re-reads the current bot and chat.
        root.querySelector('.inline-drawer-toggle')?.addEventListener('click', () => setTimeout(refreshScopeUI, 0));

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
        document.getElementById('chat')?.addEventListener('keydown', onChatKey, true);
        registerSlash();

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
