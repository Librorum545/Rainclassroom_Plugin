const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const id = '1774242362959461010';
const lesson = '1774242215168965248';
function storage() {
    const map = new Map();
    return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) };
}
function doc() {
    const listeners = new Map();
    return { cookie: '', body: null, readyState: 'loading', querySelectorAll: () => [], getElementById: () => null,
        addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]); },
        createEvent() { return { initCustomEvent(type, b, c, detail) { this.type = type; this.detail = detail; } }; },
        dispatchEvent(event) { for (const fn of listeners.get(event.type) || []) fn(event); },
    };
}
function harness(options = {}) {
    let now = 1800000000000;
    let serial = 0;
    const timers = new Map();
    const requests = [];
    const posts = [];
    const window = { console, URL, URLSearchParams, Blob, ArrayBuffer, TextDecoder, TextEncoder, AbortController, crypto: webcrypto,
        FileReader: class {
            readAsDataURL(blob) {
                blob.arrayBuffer().then(buffer => {
                    this.result = 'data:' + blob.type + ';base64,' + Buffer.from(buffer).toString('base64');
                    this.onloadend?.();
                });
            }
        },
        Date: class extends Date { static now() { return now; } },
        setTimeout(fn, delay) { const token = ++serial; timers.set(token, { fn, when: now + delay }); return token; },
        clearTimeout(token) { timers.delete(token); }, setInterval() {},
        navigator: { locks: options.locks || { request: async (key, fn) => fn() } },
        location: new URL('https://pro.yuketang.cn/lesson/student/v3/' + lesson),
        document: options.document || doc(), localStorage: options.storage || storage(), sessionStorage: storage(),
        addEventListener() {},
        GM_xmlhttpRequest(request) { requests.push(request); return { abort() { request.onabort?.(); } }; },
        request: { post: async (url, body) => { posts.push({ url, body }); return { code: 0 }; } },
    };
    window.window = window;
    window.top = options.top || window;
    vm.createContext(window);
    vm.runInContext(source.replace('    init();', `window.api = {
        decodeExerciseFont, decodeExerciseHTML, captureLms, processApiResponse, submitInSourceFrame,
        captureQuestionSlides, captureCards, processQuizSocket, receiveQuizEvent, setupQuizBridge, setupFrameListener,
        setupFrameRelay, setupQuizSocket, recoverQuizPage, observeAnswerRequest, quizQuestions, localQuestions,
        applyQuizSettings, validateQuizSettings, parseAIAnswer, randomChoices, aiEndpoint, claimQuizAttempt,
        submitQuizAnswer, quizKey, frameId, IS_TOP_WINDOW, quizRequest, quizImageBlob, askQuizAI, setupQuizForm,
        previewDecks, previewCache, previewAttempts, previewDisplay, previewFingerprint, startPreviewQuestion,
        stopPreview, pumpPreviewQueue, receivePreviewDeck, renderPreview,
        saveManualAnswer, clearManualAnswer, savedManualAnswer, createManualEditor, manualAnswers, manualDrafts,
        manuallySubmitQuestion, createManualSubmitButton,
        setPreviewAuto: value => { previewAuto = value; pumpPreviewQueue(); },
        settings: () => quizSettings, page: PAGE_WINDOW,
    };`), window);
    const api = window.api;
    const capture = (overrides = {}) => api.captureQuestionSlides({ data: { slides: [{
        id, cover: 'https://fe-static-yuketang.yuketang.cn/example.jpg',
        problem: { problemId: id, problemType: 1, body: '测试题', result: null,
            options: [{ key: 'A', value: '是' }, { key: 'B', value: '否' }], ...overrides },
    }] } });
    const unlock = (overrides = {}) => api.processQuizSocket({ op: 'unlockproblem', lessonid: lesson,
        problem: { prob: id, sid: id, dt: now, limit: -1, ...overrides } });
    const advance = async ms => {
        now += ms;
        for (const [token, t] of [...timers]) if (t.when <= now && timers.has(token)) { timers.delete(token); t.fn(); }
        await flush();
    };
    return { ...api, window, requests, posts, timers, capture, unlock, advance,
        now: () => now, q: () => api.quizQuestions.get(api.quizKey(lesson, id)) };
}
function enable(h, values = {}) {
    h.applyQuizSettings({ enabled: true, mode: 'random', delay: 3, timeout: 20, safety: 3,
        apiKey: 'test-key', baseURL: 'https://ai.example/v1', model: 'test-model', images: false, ...values });
}
function answer(h, value = '{"answer":["B"],"explanation":"理由"}') {
    const request = h.requests.find(r => r.method === 'POST');
    request.onload({ status: 200, responseText: JSON.stringify({ choices: [{ message: { content: value } }] }) });
}

test('fill blanks preserve order and duplicates in the actual v3 POST', async () => {
    const h = harness(); enable(h, { mode: 'ai-auto' });
    h.capture({ problemType: 4, options: [], blanks: [{}, {}, {}] }); h.unlock();
    answer(h, '{"answer":["z","a","z"]}'); await flush();
    assert.deepEqual(JSON.parse(JSON.stringify(h.posts[0].body.result)), ['z', 'a', 'z']);
    assert.equal(h.posts[0].body.problemType, 4);
});

test('short answer uses the official text-only subjective envelope', async () => {
    const h = harness(); enable(h, { mode: 'ai-auto' });
    h.capture({ problemType: 5, options: [] }); h.unlock();
    answer(h, '{"answer":"第一行\\n第二行"}'); await flush();
    assert.deepEqual(JSON.parse(JSON.stringify(h.posts[0].body.result)), {
        content: '第一行\n第二行', pics: [{ pic: '', thumb: '' }], videos: [],
    });
});

test('text questions never randomly submit on timeout, failure, or random mode', async () => {
    for (const type of [4, 5]) {
        for (const mode of ['random', 'ai-auto']) {
            const h = harness(); enable(h, { mode });
            h.capture({ problemType: type, options: [], blanks: [{}] }); h.unlock();
            await h.advance(60000);
            assert.equal(h.posts.length, 0);
            if (mode === 'random') assert.equal(h.requests.length, 0);
        }
        const h = harness(); enable(h, { mode: 'ai-auto' });
        h.capture({ problemType: type, options: [], blanks: [{}] }); h.unlock();
        answer(h, '{"answer":[]}'); await flush(); await h.advance(60000);
        assert.equal(h.posts.length, 0);
    }
});

test('blank count, nonempty strings and scalar types are validated', () => {
    const h = harness(); const q = { type: 4, blankCount: 2, options: [] };
    for (const values of [['one'], ['one', ''], ['one', 2], ['one', {}]]) {
        assert.throws(() => h.parseAIAnswer(JSON.stringify({ answer: values }), q));
    }
    assert.throws(() => h.parseAIAnswer('{"answer":[""]}', { type: 5, options: [] }));
});

test('text question preview works before publication and reuses its answer', async () => {
    const h = harness(); enable(h, { mode: 'ai-auto' });
    h.captureQuestionSlides({ data: { title: 'Blank deck', slides: [{ id, problem: {
        problemId: id, problemType: 4, body: 'fill', blanks: [{}, {}], result: null,
    } }] } });
    const q = [...h.previewDecks.values()][0].slides[0].question;
    assert.equal(q.blankCount, 2);
    h.startPreviewQuestion(q); answer(h, '{"answer":["second","first"]}'); await flush();
    assert.equal(h.posts.length, 0);
    h.unlock(); await flush();
    assert.equal(h.requests.length, 1); assert.equal(h.posts.length, 1);
});

function captureCardsFixture(h, { expired = false, type = 1, cover = true, answered = false } = {}) {
    h.window.location = new URL('https://pro.yuketang.cn/v2/web/studentCards/10/20/30/ppt');
    if (cover) h.captureCards({ errcode: 0, data: { start: h.now() - 1000, end: h.now() + (expired ? -1 : 60000) } },
        'https://pro.yuketang.cn/v2/api/web/cards/cover?classroom_id=10&cards_id=20');
    h.captureCards({ errcode: 0, data: { Title: 'Preclass', Slides: [{ PageIndex: 5,
        Problem: { Body: 'Question', Bullets: [{ Label: 'A', Contents: [] }, { Label: 'B', Contents: [] }] },
        problem_result: { id: 40, problem_type: type, problem_result: answered ? 'A' : null },
    }] } }, 'https://pro.yuketang.cn/v2/api/web/cards/detlist/20?classroom_id=10');
}

test('cards are preview-only by default and can be AI solved without enabling submission', async () => {
    const h = harness(); enable(h, { enabled: false, mode: 'ai-display' }); captureCardsFixture(h);
    h.setPreviewAuto(true); answer(h); await flush();
    assert.equal(h.posts.length, 0);
    assert.equal([...h.previewDecks.values()][0].slides[0].page, 5);
    assert.ok([...h.previewCache.values()][0].answer);
});

test('cards submit the HAR envelope and require errcode zero', async () => {
    for (const errcode of [0, 500003]) {
        const h = harness(); enable(h, { cardsEnabled: true });
        h.page.request.post = async (url, body) => { h.posts.push({ url, body }); return { errcode }; };
        captureCardsFixture(h); await h.advance(3000);
        assert.equal(h.posts.length, 1);
        assert.equal(h.posts[0].url, '/v2/api/web/cards/problem_result');
        assert.deepEqual(Object.keys(h.posts[0].body).sort(), ['cards_problem_id', 'classroom_id', 'duration', 'result']);
        assert.equal(h.posts[0].body.cards_problem_id, 40);
        const q = h.quizQuestions.get('cards-10-20:cards-40');
        assert.equal(q.answered === true, errcode === 0);
        await h.advance(60000); assert.equal(h.posts.length, 1);
    }
});

test('cards block expired, unknown deadline, unsupported submit types, and existing answers', async () => {
    for (const data of [{ expired: true }, { cover: false }, { type: 2 }, { answered: true }]) {
        const h = harness(); enable(h, { cardsEnabled: true }); captureCardsFixture(h, data);
        await h.advance(3000); assert.equal(h.posts.length, 0);
        assert.equal(h.previewDecks.size, 1);
    }
});

test('cards cancel on route change and manual submission', async () => {
    for (const action of ['route', 'manual']) {
        const h = harness(); enable(h, { cardsEnabled: true }); captureCardsFixture(h);
        if (action === 'route') h.window.location = new URL('https://pro.yuketang.cn/v2/web/index');
        else h.observeAnswerRequest('/v2/api/web/cards/problem_result', '{"cards_problem_id":40}');
        await h.advance(3000); assert.equal(h.posts.length, 0);
    }
});

test('saved example/2 HAR discovers the question on page five without submitting expired work', async t => {
    const path = require('node:path');
    const directory = path.resolve(__dirname, '../example/2');
    if (!fs.existsSync(directory)) return t.skip('local HAR is not distributed');
    const file = fs.readdirSync(directory).find(name => name.endsWith('.har'));
    if (!file) return t.skip('local HAR is not distributed');
    const har = JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8').replace(/^\uFEFF/, ''));
    const h = harness(); enable(h, { cardsEnabled: true });
    for (const entry of har.log.entries) {
        if (!/\/v2\/api\/web\/cards\/(cover|detlist\/\d+)/.test(entry.request.url)) continue;
        h.captureCards(JSON.parse(entry.response.content.text), entry.request.url);
    }
    const deck = [...h.previewDecks.values()][0];
    assert.equal(deck.slides.length, 6);
    const questions = deck.slides.filter(s => s.question);
    assert.equal(questions.length, 1);
    assert.equal(questions[0].page, 5);
    assert.equal(questions[0].question.options.length, 4);
    assert.ok(questions[0].question.body.length > 0);
    await h.advance(60000); assert.equal(h.posts.length, 0);
});

test('GUI separates settings and results and has no duplicate static IDs', () => {
    const html = source.split('const panelHTML = `')[1].split('`;')[0];
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
    assert.equal(ids.length, new Set(ids).size);
    const settings = html.split('<section id="rc-settings-view"')[1].split('</section>')[0];
    const answers = html.split('<section id="rc-answer-view"')[1].split('</section>')[0];
    assert.match(settings, /id="rc-quiz-form"/);
    assert.doesNotMatch(settings, /id="rc-quiz-results"/);
    assert.match(answers, /id="rc-quiz-results"/);
    assert.doesNotMatch(answers, /id="rc-quiz-apiKey"/);
});

function example3(t) {
    const path = require('node:path');
    const directory = path.resolve(__dirname, '../example/3');
    const filename = fs.existsSync(directory) && fs.readdirSync(directory).find(name => name.endsWith('.har'));
    if (!filename) { t.skip('local HAR is not distributed'); return null; }
    const entries = JSON.parse(fs.readFileSync(path.join(directory, filename), 'utf8').replace(/^\uFEFF/, '')).log.entries;
    const leaf = entries.find(e => e.request.url.includes('/leaf_info/'));
    const exercise = entries.find(e => e.request.url.includes('/get_exercise_list/'));
    const font = entries.find(e => e.request.url.includes('.ttf'));
    return { leafURL: leaf.request.url, leaf: JSON.parse(leaf.response.content.text),
        exerciseURL: exercise.request.url, exercise: JSON.parse(exercise.response.content.text),
        font: Buffer.from(font.response.content.text, 'base64') };
}

test('example/3 font outlines decode all 882 mapped characters and all ten questions', async t => {
    const fixture = example3(t); if (!fixture) return;
    const h = harness();
    const mapping = await h.decodeExerciseFont(fixture.font);
    assert.equal(mapping.size, 882);
    const texts = fixture.exercise.data.problems.map(p => ({ body: h.decodeExerciseHTML(p.content.Body, mapping),
        options: p.content.Options.map(o => h.decodeExerciseHTML(o.value, mapping)) }));
    assert.equal(texts.length, 10);
    assert.match(texts[0].body, /俄乌冲突爆发初期/);
    assert.match(texts[0].body, /无人机频频打击俄补给车队/);
    assert.equal(texts[0].options[0], '捕食者');
    assert.equal(texts[0].options[1], 'TB-2');
    assert.match(texts[9].body, /反坦克导弹/);
    assert.doesNotMatch(JSON.stringify(texts), /xuetangx-com-encrypted-font|王难|[⼀-⿿]/);
});

test('encrypted text decoder scopes mapping, preserves order, handles nesting and entities, and fails closed', () => {
    const h = harness(); const map = new Map([['王', '冲'], ['难', '突']]);
    assert.equal(h.decodeExerciseHTML('王难<span data-x=">" class="other xuetangx-com-encrypted-font"><b>王</b>&#38590;</span>&amp;', map), '王难冲突&');
    assert.equal(h.decodeExerciseHTML("<p>A &lt; B<br>公式 $x^2$</p>", map), 'A < B\n公式 $x^2$');
    for (const html of ['<span class=xuetangx-com-encrypted-font>王X</span>', '<span class="xuetangx-com-encrypted-font">王',
        '<img src="https://example.test/math.png">', '<p>&unknown;</p>']) {
        assert.throws(() => h.decodeExerciseHTML(html, map));
    }
    assert.throws(() => h.decodeExerciseHTML('<span class="xuetangx-com-encrypted-font">王</span>', null));
});

test('font parser rejects truncated files and unsupported formats', async () => {
    const h = harness();
    await assert.rejects(h.decodeExerciseFont(new Uint8Array(4)));
    await assert.rejects(h.decodeExerciseFont(new Uint8Array(100)));
});

async function captureExample3(h, fixture, { badFont = false, exerciseFirst = false } = {}) {
    h.window.location = new URL('https://pro.yuketang.cn/v2/web/iframe-exercise/3204271/6143832');
    await h.advance(fixture.exercise.data.t * 1000 - h.now());
    let pending;
    if (exerciseFirst) {
        await h.processApiResponse(fixture.exerciseURL, fixture.exercise);
        pending = h.processApiResponse(fixture.leafURL, fixture.leaf);
    } else {
        await h.processApiResponse(fixture.leafURL, fixture.leaf);
        pending = h.processApiResponse(fixture.exerciseURL, fixture.exercise);
    }
    const request = h.requests.find(r => r.method === 'GET');
    if (request) request.onload({ status: 200, response: badFont ? new Uint8Array([1, 2, 3]) : fixture.font });
    await pending; await flush();
}

test('example/3 collection sends only decoded text to AI and defaults to no submission', async t => {
    const fixture = example3(t); if (!fixture) return;
    const h = harness(); enable(h, { enabled: false, mode: 'ai-display' });
    await captureExample3(h, fixture, { exerciseFirst: true });
    const deck = [...h.previewDecks.values()][0];
    assert.equal(deck.slides.length, 10);
    assert.equal(deck.slides[0].question.decodeStatus, 'ready');
    h.setPreviewAuto(true); await flush();
    const request = h.requests.find(r => r.method === 'POST');
    assert.ok(request);
    assert.match(request.data, /俄乌冲突爆发初期/);
    assert.match(request.data, /捕食者/);
    assert.doesNotMatch(request.data, /王难|xuetangx-com-encrypted-font|exam_font_|user_id|classroom_id/);
    assert.equal(h.posts.length, 0);
    assert.equal(h.requests.filter(r => r.method === 'GET').length, 1);
    assert.equal(h.requests[0].anonymous, true);
    assert.equal(h.requests[0].headers, undefined);
});

test('font failure blocks AI preview and random or AI automatic submission', async t => {
    const fixture = example3(t); if (!fixture) return;
    for (const mode of ['random', 'ai-auto']) {
        const h = harness(); enable(h, { mode, lmsEnabled: true });
        await captureExample3(h, fixture, { badFont: true });
        h.setPreviewAuto(true); await h.advance(60000);
        assert.equal(h.posts.length, 0);
        assert.equal(h.requests.filter(r => r.method === 'POST').length, 0);
        const q = [...h.previewDecks.values()][0].slides[0].question;
        assert.equal(q.decodeStatus, 'blocked');
        assert.match(q.body, /字体还原失败/);
    }
});

test('raw encrypted markup cannot reach even a direct AI call', async () => {
    const h = harness(); enable(h, { mode: 'ai-auto' });
    const job = { settings: h.settings(), requests: new Set(), cancelled: false };
    await assert.rejects(h.askQuizAI({ type: 1, body: '<span class="xuetangx-com-encrypted-font">王</span>',
        options: [{ key: 'A', value: 'one' }] }, job));
    await assert.rejects(h.askQuizAI({ type: 1, source: 'lms', decodeStatus: 'blocked', body: 'blocked',
        options: [{ key: 'A', value: 'one' }] }, job));
    assert.equal(h.requests.length, 0);
});

test('learning-space answers use the actual array payload and success response contract', async t => {
    const fixture = example3(t); if (!fixture) return;
    const h = harness(); enable(h, { mode: 'ai-auto', lmsEnabled: true });
    h.page.request.post = async (url, body) => { h.posts.push({ url, body }); return { success: true, data: { my_count: 1 } }; };
    await captureExample3(h, fixture);
    answer(h); await flush();
    assert.equal(h.posts.length, 1);
    assert.ok(h.posts[0].url.startsWith('/mooc-api/v1/lms/exercise/problem_apply/'));
    assert.deepEqual(JSON.parse(JSON.stringify(h.posts[0].body)), { classroom_id: 3204271, problem_id: 2979529, answer: ['B'] });
    assert.equal(h.quizQuestions.get('lms-3204271-6143832-419929:lms-2979529').answered, true);
});

test('learning-space manual answers and route changes cancel pending automatic submission', async t => {
    const fixture = example3(t); if (!fixture) return;
    for (const action of ['manual', 'route']) {
        const h = harness(); enable(h, { mode: 'ai-auto', lmsEnabled: true });
        await captureExample3(h, fixture);
        if (action === 'manual') h.observeAnswerRequest('/mooc-api/v1/lms/exercise/problem_apply/', '{"classroom_id":3204271,"problem_id":2979529,"answer":["B"]}');
        else { h.window.location = new URL('https://pro.yuketang.cn/v2/web/index'); h.recoverQuizPage(); }
        answer(h); await flush();
        assert.equal(h.posts.length, 0);
    }
});

test('learning-space duplicate captures do not cancel or repeat paid AI work', async t => {
    const fixture = example3(t); if (!fixture) return;
    const h = harness(); enable(h, { mode: 'ai-display', lmsEnabled: true });
    await captureExample3(h, fixture);
    const count = h.requests.length;
    await h.processApiResponse(fixture.exerciseURL, fixture.exercise);
    await h.processApiResponse(fixture.leafURL, fixture.leaf);
    assert.equal(h.requests.length, count);
    answer(h); await flush();
    assert.ok([...h.quizQuestions.values()][0].answer);
});

test('learning-space uses the original iframe for submission and the top-level AI settings', async t => {
    const fixture = example3(t); if (!fixture) return;
    const top = harness(); const child = harness({ top: top.window });
    top.setupFrameListener(); top.setupQuizBridge(); child.setupFrameRelay(); child.setupQuizBridge();
    await top.advance(fixture.exercise.data.t * 1000 - top.now());
    enable(top, { mode: 'ai-auto', lmsEnabled: true });
    child.page.request.post = async (url, body) => { child.posts.push({ url, body }); return { success: true, data: { my_count: 1 } }; };
    await captureExample3(child, fixture);
    assert.equal(top.previewDecks.size, 1); assert.equal(child.previewDecks.size, 0);
    assert.equal(child.requests.filter(r => r.method === 'POST').length, 0);
    answer(top); await flush();
    assert.equal(top.posts.length, 0); assert.equal(child.posts.length, 1);
    assert.match(top.quizQuestions.get('lms-3204271-6143832-419929:lms-2979529').status, /提交成功/);
});

test('learning-space locked, expired, exhausted and non-homework leaves do not submit', async t => {
    const original = example3(t); if (!original) return;
    for (const kind of ['locked', 'expired', 'answered', 'exam', 'group']) {
        const fixture = { ...original, leaf: JSON.parse(JSON.stringify(original.leaf)), exercise: JSON.parse(JSON.stringify(original.exercise)) };
        if (kind === 'locked') fixture.leaf.data.is_locked = true;
        if (kind === 'expired') fixture.leaf.data.score_deadline = 1;
        if (kind === 'exam') fixture.leaf.data.leaf_type = 5;
        if (kind === 'group') fixture.exercise.data.is_group = true;
        if (kind === 'answered') fixture.exercise.data.problems.forEach(p => { p.user.my_count = 1; });
        const h = harness(); enable(h, { mode: 'random', lmsEnabled: true });
        await captureExample3(h, fixture); await h.advance(30000);
        assert.equal(h.posts.length, 0, kind);
    }
});

test('late font completion after changing page cannot start AI requests', async t => {
    const fixture = example3(t); if (!fixture) return;
    const h = harness(); enable(h, { mode: 'ai-auto', lmsEnabled: true });
    h.window.location = new URL('https://pro.yuketang.cn/v2/web/iframe-exercise/3204271/6143832');
    await h.advance(fixture.exercise.data.t * 1000 - h.now());
    await h.processApiResponse(fixture.leafURL, fixture.leaf);
    const pending = h.processApiResponse(fixture.exerciseURL, fixture.exercise);
    h.window.location = new URL('https://pro.yuketang.cn/v2/web/index'); h.recoverQuizPage();
    h.requests[0].onload({ status: 200, response: fixture.font }); await pending;
    assert.equal(h.requests.filter(r => r.method === 'POST').length, 0);
    assert.equal(h.posts.length, 0);
});

async function syntheticLms(h, overrides = {}) {
    h.window.location = new URL('https://pro.yuketang.cn/v2/web/iframe-exercise/10/20');
    await h.processApiResponse('https://pro.yuketang.cn/mooc-api/v1/lms/learn/leaf_info/10/20/', {
        success: true, data: { id: 20, classroom_id: '10', university_id: 30, leaf_type: 6, is_locked: false,
            is_group: false, is_open_type: false, publish_time: h.now() - 1000, score_deadline: h.now() + 60000,
            content_info: { leaf_type_id: 40, status: 'post' } },
    });
    return h.processApiResponse('https://pro.yuketang.cn/mooc-api/v1/lms/exercise/get_exercise_list/40/50/', {
        success: true, data: { exercise_id: 40, is_group: false, is_open_type: false, name: 'Fixture', problems: [{
            problem_id: 60, content: { ProblemType: 1, Body: '<p>Plain question</p>', Options: [{ key: 'A', value: '<p>one</p>' }] },
            user: { count: 1, my_count: 0, my_answer: [] }, ...overrides,
        }] },
    });
}

test('plain LMS questions need no font and unsuccessful responses never mark an answer or retry', async () => {
    const h = harness(); enable(h, { lmsEnabled: true });
    h.page.request.post = async (url, body, config) => {
        h.posts.push({ url, body, config }); return { success: false, data: { my_count: 1 } };
    };
    await syntheticLms(h); assert.equal(h.requests.length, 0);
    await h.advance(3000); assert.equal(h.posts.length, 1);
    const q = [...h.quizQuestions.values()][0];
    assert.notEqual(q.answered, true);
    assert.equal(h.posts[0].config.headers['classroom-id'], '10');
    assert.equal(h.posts[0].config.headers['uv-id'], '30');
    await syntheticLms(h); await h.advance(50000);
    assert.equal(h.posts.length, 1);
});

test('LMS source iframe fetch fallback includes same-origin session and the HAR tenant headers', async () => {
    const h = harness(); enable(h, { lmsEnabled: true });
    delete h.page.request;
    h.window.document.cookie = 'csrftoken=fixture-only';
    const calls = [];
    h.page.fetch = async (url, config) => {
        calls.push({ url, config }); return { ok: true, json: async () => ({ success: true, data: { my_count: 1 } }) };
    };
    await syntheticLms(h); await h.advance(3000);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].config.credentials, 'same-origin');
    assert.equal(calls[0].config.headers['X-CSRFToken'], 'fixture-only');
    assert.equal(calls[0].config.headers['university-id'], '30');
    assert.equal(calls[0].config.headers['xt-agent'], 'web');
    assert.equal([...h.quizQuestions.values()][0].answered, true);
});

test('disabled by default: deck and live question cause neither AI requests nor submissions', async () => {
    const h = harness(); h.capture(); h.unlock(); await h.advance(60000);
    assert.equal(h.posts.length, 0); assert.equal(h.requests.length, 0);
});
test('slides alone never activate unpublished or historical questions', async () => {
    const h = harness(); enable(h); h.capture(); await h.advance(60000);
    assert.equal(h.quizQuestions.size, 0); assert.equal(h.posts.length, 0);
});
test('random answer uses actual two options and exact submission schema after configured delay', async () => {
    const h = harness(); enable(h); h.capture(); h.unlock();
    await h.advance(2999); assert.equal(h.posts.length, 0);
    await h.advance(1); assert.equal(h.posts.length, 1);
    const { body, url } = h.posts[0];
    assert.equal(url, '/api/v3/lesson/problem/answer');
    assert.equal(body.problemId, id); assert.equal(body.problemType, 1);
    assert.equal(body.dt, h.now()); assert.ok(['A', 'B'].includes(body.result[0]));
    assert.match(h.q().status, /提交成功/);
});
test('question arriving before deck is activated after slide response; duplicate messages do not reset delay', async () => {
    const h = harness(); enable(h); h.unlock(); await h.advance(1000); h.capture();
    await h.advance(2000); h.unlock(); await h.advance(1000);
    assert.equal(h.posts.length, 1);
});
test('AI display emits compatible anonymous request, shows result and never submits, even at deadline', async () => {
    const h = harness(); enable(h, { mode: 'ai-display' }); h.capture(); h.unlock({ limit: 5 });
    await flush();
    assert.equal(h.requests.length, 1);
    const r = h.requests[0];
    assert.equal(r.url, 'https://ai.example/v1/chat/completions'); assert.equal(r.anonymous, true);
    assert.equal(r.headers.Authorization, 'Bearer test-key');
    assert.equal(JSON.parse(r.data).stream, false);
    assert.ok(!r.data.includes(lesson)); assert.ok(!r.data.includes(id));
    answer(h); await flush(); await h.advance(40000);
    assert.equal(h.q().answer.choices[0], 'B'); assert.equal(h.posts.length, 0);
});
test('AI automatic answer submits once and cancels timeout fallback', async () => {
    const h = harness(); enable(h, { mode: 'ai-auto' }); h.capture(); h.unlock();
    await flush(); answer(h); await flush(); await h.advance(21000);
    assert.equal(h.posts.length, 1); assert.deepEqual(Array.from(h.posts[0].body.result), ['B']);
});
test('AI timeout falls back exactly once; late response cannot submit again', async () => {
    const h = harness(); enable(h, { mode: 'ai-auto', timeout: 2 }); h.capture(); h.unlock();
    await flush(); await h.advance(2000); answer(h); await flush();
    assert.equal(h.posts.length, 1); assert.match(h.q().status, /随机兜底/);
});
test('deadline safety overrides both a long random delay and a long AI timeout', async () => {
    for (const mode of ['random', 'ai-auto']) {
        const h = harness(); enable(h, { mode, delay: 60, timeout: 60, safety: 3 }); h.capture(); h.unlock({ limit: 10 });
        await h.advance(6999); assert.equal(h.posts.length, 0);
        await h.advance(1); assert.equal(h.posts.length, 1);
    }
});
test('server now corrects clock skew and teacher extension reschedules fallback', async () => {
    const h = harness(); enable(h, { delay: 60 }); h.capture(); h.unlock({ dt: h.now() - 120000, now: h.now() - 115000, limit: 15 });
    assert.equal(h.q().deadline, h.now() + 10000);
    h.processQuizSocket({ op: 'extendtime', lessonid: lesson, problem: { prob: id, dt: h.now(), now: h.now(), limit: 30, extend: 20 } });
    await h.advance(7000); assert.equal(h.posts.length, 0);
    await h.advance(20000); assert.equal(h.posts.length, 1);
});
test('teacher close, manual answer and disabling each cancel a pending submission', async () => {
    for (const stop of [h => h.processQuizSocket({ op: 'problemfinished', lessonid: lesson, prob: id }),
        h => h.observeAnswerRequest('/api/v3/lesson/problem/answer', JSON.stringify({ problemId: id })),
        h => h.applyQuizSettings({ ...h.settings(), enabled: false })]) {
        const h = harness(); enable(h, { mode: 'ai-auto' }); h.capture(); h.unlock();
        await flush(); stop(h); answer(h); await h.advance(30000); assert.equal(h.posts.length, 0);
    }
});
test('switching to display while a cross-tab claim is waiting prevents submission', async () => {
    let unlock;
    const h = harness({ locks: { request: () => new Promise(resolve => { unlock = resolve; }) } });
    enable(h, { delay: 0 }); h.capture(); h.unlock(); await h.advance(0);
    enable(h, { mode: 'ai-display' }); unlock(true); await flush(); assert.equal(h.posts.length, 0);
});
test('expired, answered and unsupported questions never submit', async () => {
    for (const options of [{ problemType: 5 }, { result: ['A'] }, { expired: true }]) {
        const h = harness(); enable(h); h.capture(options); h.unlock({ limit: options.expired ? 0 : -1 });
        await h.advance(60000); assert.equal(h.posts.length, 0);
    }
});
test('malformed AI prose and invalid choices are rejected; multiple choice result is nonempty', () => {
    const h = harness(); h.capture(); h.unlock();
    for (const text of ['The word A appears, but B is possible', '{"answer":["C"]}', '{"answer":["A","B"]}', '{"answer":["A","A"]}']) {
        assert.throws(() => h.parseAIAnswer(text, h.q()));
    }
    assert.equal(h.parseAIAnswer('```json\n{"answer":["A"]}\n```', h.q()).choices[0], 'A');
    for (let i = 0; i < 100; i++) assert.ok(h.randomChoices({ ...h.q(), type: 2 }).length > 0);
});
test('provider configuration validates API credentials and URL without leaking the key in errors', () => {
    const h = harness();
    assert.throws(() => enable(h, { mode: 'ai-auto', apiKey: '' }), /API Key/);
    assert.throws(() => h.aiEndpoint('https://key@example.com/v1'));
    assert.throws(() => h.aiEndpoint('http://example.com/v1'));
    assert.equal(h.aiEndpoint('http://127.0.0.1:8080/v1/'), 'http://127.0.0.1:8080/v1/chat/completions');
    assert.equal(h.aiEndpoint('https://example.com/v1/chat/completions'), 'https://example.com/v1/chat/completions');
});
test('same question in two top-level tabs claims once', async () => {
    const shared = storage();
    const a = harness({ storage: shared }), b = harness({ storage: shared });
    for (const h of [a, b]) { enable(h); h.capture(); h.unlock(); }
    await Promise.all([a.advance(3000), b.advance(3000)]);
    assert.equal(a.posts.length + b.posts.length, 1);
});
test('iframe forwards question to one coordinator and submits through the originating frame', async () => {
    const top = harness(); const child = harness({ top: top.window });
    top.setupFrameListener(); top.setupQuizBridge(); child.setupFrameRelay(); child.setupQuizBridge();
    enable(top); child.capture(); child.unlock();
    assert.equal(top.quizQuestions.size, 1); assert.equal(child.quizQuestions.size, 0);
    await top.advance(3000);
    assert.equal(top.posts.length, 0); assert.equal(child.posts.length, 1);
    assert.match(top.q().status, /提交成功/);
});
test('failed or ambiguous submission is not retried on duplicate capture', async () => {
    const h = harness(); let count = 0;
    h.window.request.post = async () => { count++; throw new Error('private response content'); };
    enable(h); h.capture(); h.unlock(); await h.advance(3000);
    h.unlock(); h.capture(); await h.advance(30000);
    assert.equal(count, 1); assert.match(h.q().status, /不会自动重试/);
    assert.ok(!h.q().status.includes('private'));
});
test('reconnect ignores historical questions and only restores current unlocked question', () => {
    const h = harness(); h.capture();
    const history = [{ type: 'problem', prob: id, dt: h.now(), limit: -1 }];
    h.processQuizSocket({ op: 'hello', lessonid: lesson, slideid: 'other', timeline: history, unlockedproblem: [id] });
    assert.equal(h.quizQuestions.size, 0);
    h.processQuizSocket({ op: 'hello', lessonid: lesson, slideid: id, timeline: history, unlockedproblem: [id] });
    assert.equal(h.quizQuestions.size, 1);
});

test('AI display can show a response after the deadline without submitting', async () => {
    const h = harness(); enable(h, { mode: 'ai-display' }); h.capture(); h.unlock({ limit: 5 });
    await h.advance(6000); answer(h); await flush();
    assert.equal(h.q().answer.choices[0], 'B'); assert.equal(h.posts.length, 0);
});
test('AI display failure and timeout never trigger random fallback', async () => {
    for (const fail of [h => h.requests[0].onload({ status: 429 }), h => h.advance(21000)]) {
        const h = harness(); enable(h, { mode: 'ai-display' }); h.capture(); h.unlock();
        await flush(); await fail(h); await flush();
        assert.equal(h.posts.length, 0); assert.match(h.q().status, /失败|超时/);
    }
});
test('AI invalid answer causes random fallback in automatic mode only', async () => {
    const h = harness(); enable(h, { mode: 'ai-auto' }); h.capture(); h.unlock();
    await flush(); answer(h, '{"answer":["Z"]}'); await flush();
    assert.equal(h.posts.length, 1); assert.ok(['A', 'B'].includes(h.posts[0].body.result[0]));
});
test('unknown image host prevents sending a key or signed URL to any provider', async () => {
    const h = harness(); enable(h, { mode: 'ai-display', images: true }); h.capture(); h.unlock();
    h.q().image = 'https://unrelated.example/image?auth=private';
    h.applyQuizSettings(h.settings());
    await flush();
    assert.equal(h.requests.filter(r => r.method === 'POST').length, 0);
    assert.ok(h.requests.every(r => !r.headers?.Authorization));
});
test('WebSocket interception handles the real message shape, ignores unrelated sockets and cancels on close', async () => {
    class Socket extends EventTarget { constructor(url) { super(); this.url = url; } }
    const h = harness(); h.window.WebSocket = Socket; h.setupQuizSocket(); enable(h); h.capture();
    const other = new h.window.WebSocket('wss://other.example/wsapp/');
    const data = JSON.stringify({ op: 'unlockproblem', lessonid: lesson, problem: { prob: id, dt: h.now(), limit: -1 } });
    other.dispatchEvent(new MessageEvent('message', { data })); await flush();
    assert.equal(h.quizQuestions.size, 0);
    const socket = new h.window.WebSocket('wss://pro.yuketang.cn/wsapp/');
    assert.ok(socket instanceof Socket);
    socket.dispatchEvent(new MessageEvent('message', { data })); await flush();
    assert.equal(h.quizQuestions.size, 1);
    socket.dispatchEvent(new Event('close')); await h.advance(5000);
    assert.equal(h.posts.length, 0);
});
test('background timer waking after deadline never submits an expired question', async () => {
    const h = harness(); enable(h); h.capture(); h.unlock({ limit: 10 });
    await h.advance(60000); assert.equal(h.posts.length, 0);
});
test('changing lesson cancels the prior lesson question', async () => {
    const h = harness(); enable(h); h.capture(); h.unlock();
    h.processQuizSocket({ op: 'hello', lessonid: 'another-lesson', timeline: [] });
    await h.advance(5000); assert.equal(h.posts.length, 0);
});
test('manual submission marks shared ledger so another tab skips automatic submission', async () => {
    const shared = storage(); const a = harness({ storage: shared }), b = harness({ storage: shared });
    for (const h of [a, b]) { enable(h); h.capture(); h.unlock(); }
    a.observeAnswerRequest('/api/v3/lesson/problem/answer', JSON.stringify({ problemId: id }));
    await flush(); await b.advance(3000); assert.equal(b.posts.length, 0);
});

test('late Vue recovery respects completed and expired exercise state before starting AI', async () => {
    for (const state of [{ isComplete: true }, { timeOver: true }]) {
        const document = doc();
        const problem = { problemId: id, problemType: 1, body: '恢复测试', result: null,
            options: [{ key: 'A', value: '是' }, { key: 'B', value: '否' }] };
        const root = { lessonID: lesson, problemMap: new Map([[id, { problem }]]) };
        root.$children = [{ problemID: id, oProblem: problem, summary: {}, limit: -1, leaveTime: 0,
            $parent: root, ...state }];
        document.querySelectorAll = selector => selector === '#app' ? [{ __vue__: root }] : [];
        const h = harness({ document }); enable(h, { mode: 'ai-auto' }); h.recoverQuizPage();
        await h.advance(30000); assert.equal(h.posts.length, 0); assert.equal(h.requests.length, 0);
    }
});
test('multi-select AI submits the selected keys in sorted order', async () => {
    const h = harness(); enable(h, { mode: 'ai-auto' }); h.capture({ problemType: 2 }); h.unlock();
    await flush(); answer(h, '{"answer":["B","A"]}'); await flush();
    assert.equal(h.posts.length, 1); assert.equal(h.posts[0].body.problemType, 2);
    assert.deepEqual(Array.from(h.posts[0].body.result), ['A', 'B']);
});

test('GM promise-only API works when the legacy API is unavailable', async () => {
    const h = harness();
    delete h.window.GM_xmlhttpRequest;
    let count = 0;
    h.window.GM = { xmlHttpRequest(request) {
        count++;
        assert.equal(request.anonymous, true);
        return Promise.resolve({ status: 200, responseText: JSON.stringify({
            choices: [{ message: { content: '{"answer":["A"]}' } }],
        }) });
    } };
    enable(h, { mode: 'ai-display' }); h.capture(); h.unlock(); await flush();
    assert.equal(count, 1); assert.equal(h.q().answer.choices[0], 'A');
    assert.equal(h.posts.length, 0); assert.equal(h.timers.size, 0);
});

test('request watchdog settles even when the manager ignores timeout and abort callbacks', async () => {
    const h = harness(); let aborts = 0;
    h.window.GM_xmlhttpRequest = () => ({ abort() { aborts++; } });
    const job = { settings: h.settings(), requests: new Set(), cancelled: false, phase: 'AI 接口' };
    const result = assert.rejects(h.quizRequest({ method: 'POST', timeout: 1000 }, job), /AI 接口：请求超时/);
    await h.advance(1000); await result;
    assert.equal(aborts, 1); assert.equal(job.requests.size, 0); assert.equal(h.timers.size, 0);
});

test('duplicate callback and promise results do not duplicate automatic submissions', async () => {
    const h = harness();
    h.window.GM_xmlhttpRequest = request => {
        const response = { status: 200, responseText: '{"choices":[{"message":{"content":"A"}}]}' };
        request.onload(response);
        request.onerror({ error: 'private error' });
        return Promise.resolve(response);
    };
    enable(h, { mode: 'ai-auto' }); h.capture(); h.unlock(); await flush();
    assert.equal(h.posts.length, 1); assert.equal(h.posts[0].body.result[0], 'A');
});

test('browser direct mode omits credentials, forbids redirects and preserves answer validation', async () => {
    const h = harness(); const calls = [];
    h.window.fetch = async (url, options) => {
        calls.push({ url, options });
        return new Response('{"choices":[{"message":{"content":"B"}}]}');
    };
    enable(h, { mode: 'ai-display', transport: 'fetch' }); h.capture(); h.unlock();
    await new Promise(resolve => setImmediate(resolve)); await flush();
    assert.equal(calls.length, 1); assert.equal(calls[0].options.credentials, 'omit');
    assert.equal(calls[0].options.referrerPolicy, 'no-referrer');
    assert.equal(calls[0].options.redirect, 'error');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer test-key');
    assert.equal(h.q().answer.choices[0], 'B'); assert.equal(h.requests.length, 0);
    assert.equal(h.posts.length, 0);
});

test('direct CORS failure reports the selected transport without retrying a paid POST', async () => {
    const h = harness(); let calls = 0;
    h.window.fetch = async () => { calls++; throw new Error('private-key-and-url'); };
    enable(h, { mode: 'ai-display', transport: 'fetch' }); h.capture(); h.unlock(); await flush();
    assert.equal(calls, 1); assert.equal(h.requests.length, 0); assert.equal(h.posts.length, 0);
    assert.match(h.q().status, /AI 接口.*CORS/); assert.doesNotMatch(h.q().status, /private-key/);
});

test('disabling aborts a pending direct request and ignores its late response', async () => {
    const h = harness(); let signal, complete;
    h.window.fetch = (url, options) => {
        signal = options.signal;
        return new Promise(resolve => { complete = resolve; });
    };
    enable(h, { mode: 'ai-auto', transport: 'fetch' }); h.capture(); h.unlock();
    h.applyQuizSettings({ ...h.settings(), enabled: false });
    assert.equal(signal.aborted, true);
    complete(new Response('{"choices":[{"message":{"content":"B"}}]}'));
    await new Promise(resolve => setImmediate(resolve)); await flush();
    assert.equal(h.posts.length, 0); assert.equal(h.timers.size, 0);
});

test('image byte transport embeds the image and does not disclose its signed URL', async () => {
    const h = harness(); enable(h, { mode: 'ai-display', images: true }); h.capture(); h.unlock();
    const request = h.requests[0];
    assert.equal(request.responseType, 'arraybuffer'); assert.equal(request.anonymous, true);
    request.onload({ status: 200, response: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]).buffer });
    await new Promise(resolve => setImmediate(resolve)); await flush();
    const post = h.requests.find(r => r.method === 'POST');
    assert.ok(post);
    const image = JSON.parse(post.data).messages[1].content[1];
    assert.match(image.image_url.url, /^data:image\/jpeg;base64,/);
    assert.doesNotMatch(post.data, /yuketang|example\.jpg/);
    answer(h); await flush(); assert.equal(h.q().answer.choices[0], 'B');
});

test('HTML, oversized and unsupported image payloads never reach the AI provider', async () => {
    const h = harness();
    for (const data of [new TextEncoder().encode('<html>expired</html>').buffer,
        new ArrayBuffer(10 * 1024 * 1024 + 1), {}, new ArrayBuffer(0)]) {
        assert.throws(() => h.quizImageBlob(data), /题图读取/);
    }
    enable(h, { mode: 'ai-display', images: true }); h.capture(); h.unlock();
    h.requests[0].onload({ status: 200, response: new TextEncoder().encode('<html>expired</html>').buffer });
    await flush();
    assert.match(h.q().status, /题图读取/);
    assert.equal(h.requests.filter(r => r.method === 'POST').length, 0);
    assert.equal(h.posts.length, 0);
});

test('image timeout identifies the stage and late bytes cannot start an AI POST', async () => {
    const h = harness(); enable(h, { mode: 'ai-display', images: true }); h.capture(); h.unlock();
    await h.advance(21000);
    assert.match(h.q().status, /题图读取/);
    h.requests[0].onload({ status: 200, response: Uint8Array.from([0xff, 0xd8, 0xff]).buffer });
    await flush(); assert.equal(h.requests.length, 1); assert.equal(h.posts.length, 0);
});

test('HTTP errors and status zero show useful hints without provider response or key leakage', async () => {
    for (const [status, hint] of [[401, /API Key/], [429, /额度/], [0, /域名授权/]]) {
        const h = harness(); enable(h, { mode: 'ai-display' }); h.capture(); h.unlock();
        h.requests[0].onload({ status, responseText: 'secret-token' }); await flush();
        assert.match(h.q().status, hint); assert.doesNotMatch(h.q().status, /secret-token|test-key/);
        assert.equal(h.posts.length, 0);
    }
});

test('random mode requires confirmation, cancellation restores selection, and only saving applies it', () => {
    const document = doc(); const fields = new Map(); let writes = 0;
    document.getElementById = name => {
        if (!fields.has(name)) fields.set(name, { value: '', checked: false,
            listeners: {}, setAttribute() {}, replaceChildren() {},
            addEventListener(event, fn) { this.listeners[event] = fn; } });
        return fields.get(name);
    };
    const h = harness({ document }); h.window.GM_setValue = () => { writes++; };
    let accepted = false; const prompts = [];
    h.window.confirm = message => { prompts.push(message); return accepted; };
    h.setupQuizForm();
    const field = name => fields.get('rc-quiz-' + name);
    const choose = mode => { field('mode').value = mode; field('mode').listeners.change(); };
    assert.equal(field('mode').value, 'ai-display');
    assert.equal(field('enabled').checked, false);
    assert.equal(field('safety').disabled, true);
    assert.equal(h.validateQuizSettings({}).mode, 'ai-display');
    assert.equal(h.validateQuizSettings({ mode: 'manual' }).mode, 'manual');

    choose('random');
    assert.equal(prompts.length, 1); assert.match(prompts[0], /随机选择并自动提交/);
    assert.equal(field('mode').value, 'ai-display');
    assert.equal(field('safety').disabled, true);
    choose('manual'); choose('random');
    assert.equal(prompts.length, 2); assert.equal(field('mode').value, 'manual');
    assert.equal(field('safety').disabled, false);

    accepted = true; choose('random');
    assert.equal(field('mode').value, 'random'); assert.equal(prompts.length, 3);
    assert.equal(h.settings().mode, 'ai-display'); assert.equal(writes, 0);
    field('form').listeners.submit({ preventDefault() {} });
    assert.equal(h.settings().mode, 'random'); assert.equal(writes, 1);
    choose('ai-auto'); choose('ai-display');
    assert.equal(prompts.length, 3);
    accepted = false; choose('random');
    assert.equal(prompts.length, 4); assert.equal(field('mode').value, 'ai-display');
    assert.equal(writes, 1); assert.equal(h.requests.length, 0); assert.equal(h.posts.length, 0);
});

test('connection test uses unsaved form settings without enabling, saving or submitting a classroom answer', async () => {
    const document = doc(); const fields = new Map(); let writes = 0;
    document.getElementById = name => {
        if (!fields.has(name)) fields.set(name, { value: '', checked: false,
            listeners: {}, setAttribute() {}, replaceChildren() {},
            addEventListener(event, fn) { this.listeners[event] = fn; } });
        return fields.get(name);
    };
    const h = harness({ document }); h.window.GM_setValue = () => { writes++; };
    h.setupQuizForm();
    const field = name => fields.get('rc-quiz-' + name);
    for (const [key, value] of Object.entries({ mode: 'ai-display', baseURL: 'https://ai.example/v1',
        apiKey: 'unsaved-key', model: 'probe-model', transport: 'gm' })) field(key).value = value;
    field('images').checked = true;
    const pending = field('test').listeners.click();
    assert.equal(h.requests.length, 1); assert.equal(h.requests[0].method, 'POST');
    const data = JSON.parse(h.requests[0].data);
    assert.equal(data.messages[1].content.length, 1); assert.equal(data.model, 'probe-model');
    assert.equal(h.requests[0].headers.Authorization, 'Bearer unsaved-key');
    answer(h); await pending;
    assert.equal(h.settings().enabled, false); assert.equal(h.settings().apiKey, '');
    assert.equal(h.posts.length, 0); assert.equal(writes, 0); assert.equal(h.quizQuestions.size, 0);
    assert.match(field('message').textContent, /连接成功/);
});

function previewDeck(h, overrides = {}) {
    h.captureQuestionSlides({ data: { title: '预览课件', version: 'v1', slides: [
        { id: 'cover', index: 1, cover: 'https://fe-static-yuketang.yuketang.cn/cover.jpg' },
        { id, index: 19, cover: 'https://fe-static-yuketang.yuketang.cn/example.jpg', problem: {
            problemId: id, problemType: 1, body: '测试题', result: null,
            options: [{ key: 'A', value: '是' }, { key: 'B', value: '否' }], ...overrides,
        } },
    ] } }, 'https://pro.yuketang.cn/api/v3/lesson/presentation/fetch?lesson_id=' + lesson + '&presentation_id=deck');
    return [...h.previewDecks.values()][0]?.slides.find(s => s.question)?.question;
}

test('manual-only mode needs no API and waits for publication before submitting the saved answer', async () => {
    const h = harness(); enable(h, { mode: 'manual', apiKey: '', baseURL: '', model: '' });
    const q = previewDeck(h); h.saveManualAnswer(q, ['B']);
    await h.advance(60000); assert.equal(h.posts.length, 0); assert.equal(h.requests.length, 0);
    h.unlock(); await h.advance(2999); assert.equal(h.posts.length, 0);
    await h.advance(1); assert.equal(h.posts.length, 1); assert.equal(h.posts[0].body.result[0], 'B');
    await h.advance(60000); assert.equal(h.posts.length, 1);
});

test('manual catch-up submits saved answers without a publication event, including with automation disabled', async () => {
    for (const mode of ['manual', 'ai-display', 'ai-auto', 'random']) {
        const h = harness(); enable(h, { mode, enabled: false });
        const q = previewDeck(h); h.saveManualAnswer(q, ['B']);
        await h.advance(10000); assert.equal(h.posts.length, 0);
        await h.manuallySubmitQuestion(q);
        assert.equal(h.posts.length, 1, mode); assert.equal(h.posts[0].body.result[0], 'B');
        assert.match(h.q().status, /提交成功/);
        await h.manuallySubmitQuestion(q); await h.advance(60000);
        assert.equal(h.posts.length, 1); assert.equal(h.requests.length, 0);
    }
});

test('random catch-up needs no publish event or AI answer and sorts a valid multi-selection', async () => {
    for (const type of [1, 2]) {
        const h = harness(); enable(h, { mode: 'random' });
        const q = previewDeck(h, { problemType: type });
        h.previewCache.set(h.previewFingerprint(q), { answer: { choices: ['X'] } });
        await h.manuallySubmitQuestion(q);
        const result = Array.from(h.posts[0].body.result);
        assert.ok(result.length > 0); assert.ok(result.every(v => ['A', 'B'].includes(v)));
        if (type === 1) assert.equal(result.length, 1);
        assert.deepEqual(result, result.slice().sort()); assert.equal(h.requests.length, 0);
        assert.match(h.q().status, /随机答案/);
    }
});

test('manual catch-up bypasses the timer for finite and unlimited published questions', async () => {
    for (const limit of [60, -1]) {
        const h = harness(); enable(h, { mode: 'random', delay: 30 });
        const q = previewDeck(h); h.unlock({ limit });
        assert.equal(h.posts.length, 0);
        await h.manuallySubmitQuestion(q);
        assert.equal(h.posts.length, 1);
        await h.advance(60000); assert.equal(h.posts.length, 1);
    }
});

test('explicit text answers and cached AI suggestions can be submitted in display-only mode', async () => {
    const h = harness(); enable(h, { mode: 'ai-display' });
    const q = previewDeck(h); const entry = h.startPreviewQuestion(q); answer(h); await entry.promise;
    await h.manuallySubmitQuestion(q);
    assert.equal(h.posts[0].body.result[0], 'B');
    for (const type of [4, 5]) {
        const text = harness(); const tq = previewDeck(text, { problemType: type, options: [], blanks: [{}, {}] });
        const values = type === 4 ? ['同', '同'] : ['第一行\n第二行'];
        await text.manuallySubmitQuestion(tq, values);
        const result = text.posts[0].body.result;
        assert.deepEqual(type === 4 ? Array.from(result) : [result.content], values);
    }
});

test('manual catch-up rejects invalid answers, expired, closed, answered and unsupported questions', async () => {
    for (const state of ['invalid', 'expired', 'closed', 'answered', 'unsupported', 'changed', 'no-answer']) {
        const h = harness(); enable(h, { mode: 'manual' }); const q = previewDeck(h);
        h.unlock({ limit: state === 'expired' ? 1 : -1 });
        if (state === 'expired') await h.advance(1001);
        if (state === 'closed') h.processQuizSocket({ op: 'problemfinished', lessonid: lesson, prob: id });
        if (state === 'answered') h.observeAnswerRequest('/api/v3/lesson/problem/answer', JSON.stringify({ problemId: id }));
        if (state === 'changed') previewDeck(h, { body: 'New version' });
        await h.manuallySubmitQuestion(state === 'unsupported' ? { ...q, source: 'lms', decodeStatus: 'blocked' } : q,
            state === 'no-answer' ? undefined : state === 'invalid' ? ['X'] : ['A']);
        assert.equal(h.posts.length, 0, state);
    }
});

test('source checks reject closure events, navigation and stale versions even without publication', async () => {
    for (const state of ['problemfinished', 'lessonfinished', 'navigation', 'version']) {
        const h = harness(); const q = previewDeck(h);
        if (state === 'navigation') h.window.location = new URL('https://pro.yuketang.cn/lesson/student/v3/other');
        else if (state === 'version') previewDeck(h, { body: 'New version' });
        else h.processQuizSocket({ op: state, lessonid: lesson, prob: id });
        await h.manuallySubmitQuestion(q, ['A']);
        assert.equal(h.posts.length, 0, state);
    }
});

test('manual catch-up keeps source iframe routing when no publication was received', async () => {
    const top = harness(); const child = harness({ top: top.window });
    top.setupFrameListener(); top.setupQuizBridge(); child.setupFrameRelay(); child.setupQuizBridge();
    enable(top, { mode: 'random' }); previewDeck(child);
    const q = [...top.previewDecks.values()][0].slides.find(s => s.question).question;
    await top.manuallySubmitQuestion(q);
    assert.equal(top.posts.length, 0); assert.equal(child.posts.length, 1);
    assert.match(top.q().status, /提交成功/);
    await top.manuallySubmitQuestion(q); assert.equal(child.posts.length, 1);
});

test('manual catch-up races neither an AI response nor repeated clicks into duplicate submissions', async () => {
    const h = harness(); enable(h, { mode: 'ai-auto' }); const q = previewDeck(h); h.unlock();
    const first = h.manuallySubmitQuestion(q, ['A']);
    const second = h.manuallySubmitQuestion(q, ['B']); answer(h);
    await Promise.all([first, second]); await h.advance(60000);
    assert.equal(h.posts.length, 1); assert.equal(h.posts[0].body.result[0], 'A');
});

test('manual catch-up keeps cross-tab deduplication and never retries ambiguous failures', async () => {
    const shared = storage();
    const a = harness({ storage: shared }); const b = harness({ storage: shared });
    const qa = previewDeck(a), qb = previewDeck(b);
    a.page.request.post = async (url, body) => { a.posts.push({ url, body }); throw new Error('timeout'); };
    await a.manuallySubmitQuestion(qa, ['A']);
    assert.match(a.q().status, /未确认保存/);
    await a.manuallySubmitQuestion(qa, ['A']); await b.manuallySubmitQuestion(qb, ['B']);
    assert.equal(a.posts.length, 1); assert.equal(b.posts.length, 0);
});

test('manual catch-up is cancelled when settings or question version changes while claiming a submission', async () => {
    for (const change of ['settings', 'version']) {
        let release;
        const h = harness({ locks: { request: async (key, fn) => { await new Promise(resolve => { release = resolve; }); return fn(); } } });
        const q = previewDeck(h); const pending = h.manuallySubmitQuestion(q, ['A']);
        if (change === 'settings') enable(h, { enabled: false });
        else previewDeck(h, { body: 'New version' });
        release(); await pending;
        assert.equal(h.posts.length, 0, change);
    }
});

test('manual buttons submit current draft values or random choices and become disabled after submission', async () => {
    class Element {
        constructor(tag) { this.tagName = tag; this.children = []; this.listeners = {}; }
        append(...children) { this.children.push(...children); }
        addEventListener(name, fn) { this.listeners[name] = fn; }
    }
    const document = doc(); document.createElement = tag => new Element(tag);
    const h = harness({ document }); const q = previewDeck(h);
    assert.equal(h.createManualSubmitButton(q).disabled, true);
    const editor = h.createManualEditor(q);
    editor.fields[1].checked = true;
    await editor.node.children.find(n => n.textContent === '手动提交当前填写答案').listeners.click();
    assert.equal(h.posts[0].body.result[0], 'B'); assert.equal(h.createManualSubmitButton(q).disabled, true);
    const random = harness({ document }); enable(random, { mode: 'random' }); const rq = previewDeck(random);
    const button = random.createManualSubmitButton(rq);
    assert.equal(button.textContent, '手动补交（随机答案）'); assert.equal(button.disabled, false);
    await button.listeners.click(); assert.equal(random.posts.length, 1);
});

test('unlimited Vue recovery works without a remaining-time value', async () => {
    const document = doc(); const h = harness({ document }); h.capture();
    const root = { lessonID: lesson, $children: [] };
    root.$children.push({ problemID: id, oProblem: {}, summary: {}, limit: -1, $parent: root });
    document.querySelectorAll = () => [{ __vue__: root }];
    enable(h, { mode: 'random' }); h.recoverQuizPage();
    assert.equal(h.q().deadline, null); await h.advance(3000); assert.equal(h.posts.length, 1);
});

test('manual source recovery enforces remaining time and completion when publication was missed', async () => {
    for (const state of [{ leaveTime: 60 }, { leaveTime: 0 }, { leaveTime: 60, isComplete: true },
        { leaveTime: 60, timeOver: true }]) {
        const document = doc(); const h = harness({ document }); const q = previewDeck(h);
        const root = { lessonID: lesson, $children: [] };
        root.$children.push({ problemID: id, oProblem: {}, summary: {}, limit: 60, $parent: root, ...state });
        document.querySelectorAll = () => [{ __vue__: root }];
        await h.manuallySubmitQuestion(q, ['B']);
        assert.equal(h.posts.length, state.leaveTime > 0 && !state.isComplete && !state.timeOver ? 1 : 0);
    }
});

test('manual mode never guesses an unanswered question, even at deadline', async () => {
    const h = harness(); enable(h, { mode: 'manual' }); previewDeck(h); h.unlock({ limit: 5 });
    await h.advance(30000); assert.equal(h.posts.length, 0); assert.equal(h.requests.length, 0);
});

test('saved user answers override cached AI and random modes without any new provider call', async () => {
    for (const mode of ['ai-auto', 'random']) {
        const h = harness(); enable(h, { mode }); const q = previewDeck(h);
        const entry = h.startPreviewQuestion(q); answer(h); await entry.promise;
        h.saveManualAnswer(q, ['A']); h.unlock(); await h.advance(3000);
        assert.equal(h.posts.length, 1); assert.equal(h.posts[0].body.result[0], 'A');
        assert.equal(h.requests.filter(r => r.method === 'POST').length, 1);
    }
});

test('editing an active AI request cancels it and its late answer cannot replace the user answer', async () => {
    const h = harness(); enable(h, { mode: 'ai-auto' }); const q = previewDeck(h); h.unlock();
    h.saveManualAnswer(q, ['A']); answer(h); await flush(); await h.advance(3000);
    assert.equal(h.posts.length, 1); assert.equal(h.posts[0].body.result[0], 'A');
    assert.equal(h.q().answer.source, 'manual');
});

test('editing a scheduled manual answer replaces it; clearing it restores manual waiting', async () => {
    const h = harness(); enable(h, { mode: 'manual' }); const q = previewDeck(h);
    h.saveManualAnswer(q, ['A']); h.unlock(); await h.advance(1000);
    h.saveManualAnswer(q, ['B']); await h.advance(2000); assert.equal(h.posts.length, 0);
    h.clearManualAnswer(q); await h.advance(10000); assert.equal(h.posts.length, 0);
    h.saveManualAnswer(q, ['B']); await h.advance(3000);
    assert.equal(h.posts.length, 1); assert.equal(h.posts[0].body.result[0], 'B');
});

test('saved text answers preserve blank order, duplicates and subjective newlines', async () => {
    for (const type of [4, 5]) {
        const h = harness(); enable(h, { mode: 'manual', apiKey: '', baseURL: '', model: '' });
        const q = previewDeck(h, { problemType: type, options: [], blanks: [{}, {}, {}] });
        const values = type === 4 ? ['z', 'a', 'z'] : ['第一段\n第二段'];
        h.saveManualAnswer(q, values); h.unlock(); await h.advance(3000);
        assert.equal(h.posts.length, 1);
        const result = h.posts[0].body.result;
        if (type === 4) assert.deepEqual(JSON.parse(JSON.stringify(result)), values);
        else assert.equal(result.content, values[0]);
        assert.equal(h.requests.length, 0);
    }
});

test('manual answer validation rejects empty or foreign options, duplicate choices and missing blanks', () => {
    const h = harness(); let q = previewDeck(h);
    for (const values of [[], ['X'], ['A', 'B'], ['A', 'A']]) assert.throws(() => h.saveManualAnswer(q, values));
    q = previewDeck(h, { problemType: 4, options: [], blanks: [{}, {}] });
    for (const values of [['one'], ['', 'two'], [1, 'two']]) assert.throws(() => h.saveManualAnswer(q, values));
    assert.equal(h.manualAnswers.size, 0);
});

test('manual multi-select sorts actual keys and avoids all AI traffic', async () => {
    const h = harness(); enable(h, { mode: 'manual' });
    const q = previewDeck(h, { problemType: 2 });
    h.saveManualAnswer(q, ['B', 'A']); h.unlock(); await h.advance(3000);
    assert.deepEqual(JSON.parse(JSON.stringify(h.posts[0].body.result)), ['A', 'B']);
    assert.equal(h.requests.length, 0);
});

test('the source frame rejects a stale fingerprint even when both versions allow the same choice', async () => {
    const h = harness(); const q = previewDeck(h); h.unlock();
    previewDeck(h, { body: 'Different question' });
    await assert.rejects(h.submitInSourceFrame(h.q().key, ['A'], h.previewFingerprint(q)));
    assert.equal(h.posts.length, 0);
});

test('manual answers survive AI settings changes but not question content changes', () => {
    const h = harness(); enable(h, { mode: 'manual' }); const q = previewDeck(h); h.saveManualAnswer(q, ['A']);
    enable(h, { mode: 'manual', model: 'different' }); assert.ok(h.savedManualAnswer(q));
    const updated = previewDeck(h, { body: 'Changed' });
    assert.equal(h.savedManualAnswer(updated), undefined); assert.equal(h.manualAnswers.size, 0);
    assert.throws(() => h.saveManualAnswer(q, ['A']), /变化/);
});

test('manual answers are lesson-scoped and display-only, disabled, closed or answered states never submit', async () => {
    for (const state of ['display', 'disabled', 'closed', 'answered', 'lesson']) {
        const h = harness(); enable(h, { mode: state === 'display' ? 'ai-display' : 'manual', enabled: state !== 'disabled' });
        const q = previewDeck(h); h.saveManualAnswer(q, ['A']); h.unlock();
        if (state === 'closed') h.processQuizSocket({ op: 'problemfinished', lessonid: lesson, prob: id });
        if (state === 'answered') h.observeAnswerRequest('/api/v3/lesson/problem/answer', JSON.stringify({ problemId: id }));
        if (state === 'lesson') h.processQuizSocket({ op: 'unlockproblem', lessonid: 'other-lesson', problem: { prob: id, dt: h.now(), limit: -1 } });
        await h.advance(30000); assert.equal(h.posts.length, 0, state);
        assert.equal(h.requests.length, 0, state);
    }
});

test('manual answer travels through the source iframe and cannot bypass LMS decoding', async () => {
    const top = harness(); const child = harness({ top: top.window });
    top.setupFrameListener(); top.setupQuizBridge(); child.setupFrameRelay(); child.setupQuizBridge();
    enable(top, { mode: 'manual' }); previewDeck(child);
    const q = [...top.previewDecks.values()][0].slides.find(s => s.question).question;
    top.saveManualAnswer(q, ['B']); child.unlock(); await top.advance(3000);
    assert.equal(top.posts.length, 0); assert.equal(child.posts.length, 1);
    assert.equal(child.posts[0].body.result[0], 'B');
    assert.throws(() => top.saveManualAnswer({ ...q, source: 'lms', decodeStatus: 'blocked' }, ['A']));
});

test('LMS manual answers reuse the decoded source and the existing submission envelope', async () => {
    const h = harness(); enable(h, { mode: 'manual', lmsEnabled: true });
    h.page.request.post = async (url, body) => { h.posts.push({ url, body }); return { success: true, data: { my_count: 1 } }; };
    await syntheticLms(h);
    const q = [...h.previewDecks.values()][0].slides[0].question;
    h.saveManualAnswer(q, ['A']); await h.advance(3000);
    assert.equal(h.posts.length, 1); assert.equal(h.posts[0].body.answer[0], 'A');
    assert.equal(h.requests.length, 0);
});

test('a question revision changing during the cross-tab claim cancels a manual submission', async () => {
    let release;
    const h = harness({ locks: { request: async (key, fn) => { await new Promise(resolve => { release = resolve; }); return fn(); } } });
    enable(h, { mode: 'manual' }); const q = previewDeck(h); h.saveManualAnswer(q, ['B']); h.unlock();
    await h.advance(3000); previewDeck(h, { body: 'New question text' }); release(); await flush();
    assert.equal(h.posts.length, 0);
});

test('manual editor prefills AI, keeps drafts through rerenders, and saves the edited answer', () => {
    class Element {
        constructor(tag) { this.tagName = tag; this.children = []; this.listeners = {}; }
        append(...children) { this.children.push(...children); }
        addEventListener(name, fn) { this.listeners[name] = fn; }
    }
    const document = doc(); document.createElement = tag => new Element(tag);
    const h = harness({ document }); const q = previewDeck(h, { problemType: 5, options: [] });
    const first = h.createManualEditor(q, { choices: ['AI 原文'] });
    assert.equal(first.fields[0].value, 'AI 原文');
    first.fields[0].value = '修改后的正文\n第二段'; first.fields[0].listeners.input();
    const second = h.createManualEditor(q, { choices: ['迟到的 AI 文本'] });
    assert.equal(second.fields[0].value, '修改后的正文\n第二段');
    second.node.children.find(n => n.tagName === 'button' && n.textContent.startsWith('保存')).listeners.click();
    assert.equal(h.savedManualAnswer(q).choices[0], '修改后的正文\n第二段');
    assert.equal(h.posts.length, 0); assert.equal(h.requests.length, 0);
});

test('deck captures page positions before publication with preview content/images/AI off by default', async () => {
    const h = harness(); const question = previewDeck(h); await h.advance(60000);
    const deck = [...h.previewDecks.values()][0];
    assert.equal(deck.slides.length, 2); assert.equal(deck.slides[1].page, 19);
    assert.equal(question.id, id); assert.equal(question.body, '测试题');
    assert.equal(h.previewDisplay.content, false); assert.equal(h.previewDisplay.images, false);
    assert.equal(h.quizQuestions.size, 0); assert.equal(h.posts.length, 0); assert.equal(h.requests.length, 0);
});

test('manual pre-answering works while classroom answering is disabled and never submits', async () => {
    const h = harness(); enable(h, { enabled: false, mode: 'random' });
    const q = previewDeck(h); const entry = h.startPreviewQuestion(q); answer(h); await entry.promise;
    assert.equal(entry.answer.choices[0], 'B'); assert.equal(h.posts.length, 0); assert.equal(h.quizQuestions.size, 0);
    assert.equal(h.settings().enabled, false); assert.equal(h.settings().mode, 'random');
});

test('published AI question reuses a precomputed answer without another provider request', async () => {
    const h = harness(); enable(h, { enabled: false, mode: 'ai-auto' });
    const q = previewDeck(h); const entry = h.startPreviewQuestion(q); answer(h); await entry.promise;
    enable(h, { mode: 'ai-auto' }); h.unlock(); await flush();
    assert.equal(h.requests.length, 1); assert.equal(h.posts.length, 1);
    assert.equal(h.posts[0].body.result[0], 'B');
});

test('publication shares an in-flight preview request rather than making a duplicate POST', async () => {
    const h = harness(); enable(h, { mode: 'ai-auto' });
    const q = previewDeck(h); const entry = h.startPreviewQuestion(q); h.unlock();
    assert.equal(h.requests.length, 1); assert.equal(entry.claimed, true);
    answer(h); await entry.promise; await flush();
    assert.equal(h.posts.length, 1); assert.equal(h.posts[0].body.result[0], 'B');
});

test('live deadline cancels a shared pre-answer and late result never causes a second submission', async () => {
    const h = harness(); enable(h, { mode: 'ai-auto' });
    const q = previewDeck(h); const entry = h.startPreviewQuestion(q); h.unlock({ limit: 5 });
    await h.advance(2000); await entry.promise.catch(() => {});
    answer(h); await flush(); assert.equal(h.posts.length, 1);
});

test('content/version and provider changes invalidate preview answers before live use', async () => {
    const h = harness(); enable(h, { mode: 'ai-display' });
    const q = previewDeck(h); const entry = h.startPreviewQuestion(q); answer(h); await entry.promise;
    previewDeck(h, { body: '修改后的题干' }); h.unlock(); await flush();
    assert.equal(h.requests.length, 2); assert.equal(h.q().answer, undefined);
    h.applyQuizSettings({ ...h.settings(), enabled: false, model: 'another-model' });
    assert.equal(h.previewCache.size, 0); assert.equal(h.posts.length, 0);
});

test('automatic preview queue is serial and failed requests are not automatically retried', async () => {
    const h = harness(); enable(h, { enabled: false });
    const first = previewDeck(h);
    h.receivePreviewDeck({ key: lesson + ':deck', lesson, title: '两题', slides: [
        { page: 1, question: first }, { page: 2, question: { ...first, id: 'second' } },
    ] });
    h.setPreviewAuto(true); assert.equal(h.requests.length, 1);
    h.requests[0].onerror({}); await flush(); await h.advance(0);
    assert.equal(h.requests.length, 2);
    h.requests[1].onload({ status: 200, responseText: '{"choices":[{"message":{"content":"A"}}]}' });
    await flush(); await h.advance(0); await h.advance(60000);
    assert.equal(h.requests.length, 2); assert.equal(h.posts.length, 0);
});

test('stopping the preview queue aborts work and requires explicit action to restart', async () => {
    const h = harness(); enable(h, { enabled: false }); previewDeck(h); h.setPreviewAuto(true);
    h.stopPreview(); await flush(); await h.advance(60000);
    assert.equal(h.requests.length, 1); assert.equal(h.posts.length, 0);
    assert.match([...h.previewCache.values()][0].status, /停止/);
});

test('preview cancellation also releases a queue stuck in image conversion', async () => {
    const h = harness(); enable(h, { enabled: false, images: true });
    h.window.FileReader = class { readAsDataURL() {} };
    const q = previewDeck(h); const entry = h.startPreviewQuestion(q);
    h.requests[0].onload({ status: 200, response: Uint8Array.from([0xff, 0xd8, 0xff]).buffer }); await flush();
    h.stopPreview(); await assert.rejects(entry.promise, /取消/);
    assert.equal(entry.job, null); assert.equal(h.requests.length, 1);
});

test('iframe preview arrives at the top coordinator before a live question exists', async () => {
    const top = harness(); const child = harness({ top: top.window });
    top.setupFrameListener(); child.setupFrameRelay();
    previewDeck(child); await flush();
    assert.equal(top.previewDecks.size, 1); assert.equal(child.previewDecks.size, 0);
    assert.equal(top.quizQuestions.size, 0); assert.equal(top.requests.length, 0);
    assert.equal(top.previewDecks.values().next().value.slides[1].page, 19);
});

test('automatic preview never duplicates work for an already published live question', async () => {
    const h = harness(); enable(h, { mode: 'ai-display' }); previewDeck(h); h.unlock();
    h.setPreviewAuto(true); await flush(); assert.equal(h.requests.length, 1);
    assert.equal(h.previewCache.size, 0);
});

test('preview cache cannot be used to submit an unpublished question or one in display mode', async () => {
    const h = harness(); enable(h, { mode: 'ai-display' });
    const q = previewDeck(h); const entry = h.startPreviewQuestion(q); answer(h); await entry.promise;
    await h.advance(60000); assert.equal(h.posts.length, 0);
    h.unlock(); await flush(); assert.equal(h.q().answer.choices[0], 'B'); assert.equal(h.posts.length, 0);
});

test('an authentication or quota error pauses the automatic preview queue', async () => {
    const h = harness(); enable(h, { enabled: false }); const q = previewDeck(h);
    h.receivePreviewDeck({ key: lesson + ':deck', lesson, title: '两题', slides: [
        { page: 1, question: q }, { page: 2, question: { ...q, id: 'second' } },
    ] });
    h.setPreviewAuto(true); h.requests[0].onload({ status: 401 }); await flush(); await h.advance(60000);
    assert.equal(h.requests.length, 1); assert.equal(h.posts.length, 0);
});

test('classroom end cancels a preview even when no live question has been published', async () => {
    const h = harness(); enable(h, { enabled: false }); previewDeck(h); h.setPreviewAuto(true);
    h.processQuizSocket({ op: 'lessonfinished', lessonid: lesson });
    await flush(); await h.advance(60000);
    assert.match([...h.previewCache.values()][0].status, /停止/); assert.equal(h.posts.length, 0);
});

test('unsafe image URLs are stripped at the preview frame boundary', () => {
    const h = harness();
    h.receivePreviewDeck({ key: 'unsafe', title: '<img onerror=bad>', slides: [
        { page: 1, image: 'javascript:bad', question: { id, type: 1, body: '<script>bad</script>',
            options: [{ key: 'A', value: '<b>raw text</b>' }], image: 'https://secret@evil.example/img' } },
    ] });
    const slide = h.previewDecks.get('unsafe').slides[0];
    assert.equal(slide.image, ''); assert.equal(slide.question.image, '');
    assert.equal(slide.question.body, '<script>bad</script>');
    assert.equal(h.requests.length, 0);
});

test('preview renderer creates images/text only when selected and limits each group to eight pages', () => {
    class Element {
        constructor(tag) { this.tagName = tag; this.children = []; this.textContent = ''; }
        append(...nodes) { this.children.push(...nodes); }
        replaceChildren(...nodes) { this.children = nodes; }
        addEventListener() {}
    }
    const document = doc(); const fields = new Map();
    document.createElement = tag => new Element(tag);
    document.getElementById = name => {
        if (!name.startsWith('rc-preview-')) return null;
        if (!fields.has(name)) fields.set(name, new Element('div'));
        return fields.get(name);
    };
    const h = harness({ document }); const question = previewDeck(h);
    h.receivePreviewDeck({ key: lesson + ':deck', lesson, title: '<raw title>', slides: Array.from({ length: 20 }, (_, i) => ({
        page: i + 1, image: 'https://fe-static-yuketang.yuketang.cn/example.jpg', question: { ...question, id: 'q-' + i },
    })) });
    const cards = () => fields.get('rc-preview-pages').children;
    assert.equal(cards().length, 8);
    assert.ok(cards().every(card => !card.children.some(n => n.tagName === 'img' || n.textContent.includes('测试题'))));
    h.previewDisplay.images = true; h.previewDisplay.content = true; h.renderPreview();
    assert.ok(cards().every(card => card.children.some(n => n.tagName === 'img' && n.loading === 'lazy'
        && n.referrerPolicy === 'no-referrer')));
    assert.ok(cards().every(card => card.children.some(n => n.textContent.includes('测试题'))));
    const same = cards()[0]; h.renderPreview(); assert.equal(cards()[0], same);
    enable(h, { enabled: false, mode: 'random' });
    assert.ok(cards().every(card => card.children.some(n => n.textContent === '手动补交（随机答案）')));
    enable(h, { enabled: false, mode: 'manual' });
    assert.ok(cards().every(card => card.children.some(n => n.textContent === '手动提交答案')));
    h.previewDisplay.images = false; h.renderPreview();
    assert.ok(cards().every(card => !card.children.some(n => n.tagName === 'img')));
    assert.equal(h.requests.length, 0); assert.equal(h.posts.length, 0);
});
