const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
function storage() {
    const values = new Map();
    return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)) };
}
function harness(options = {}) {
    let now = 1800000000000;
    let serial = 0;
    const timers = new Map();
    const calls = [];
    const navigations = [];
    const openedTabs = [];
    const current = new URL(options.url || 'https://pro.yuketang.cn/v2/web/index');
    current.assign = url => navigations.push(url);
    const window = {
        console, URL, URLSearchParams, Blob, ArrayBuffer, TextEncoder, TextDecoder, AbortController,
        crypto: webcrypto, Date: class extends Date { static now() { return now; } },
        location: current, document: { getElementById: () => null, querySelectorAll: () => [] },
        localStorage: options.storage || storage(), sessionStorage: storage(),
        GM_getValue: (_key, fallback) => fallback, GM_setValue() {},
        GM_openInTab(url, { active }) {
            options.openTab?.();
            openedTabs.push({ url, active });
        },
        navigator: { locks: { request: async (_key, fn) => fn() } },
        setTimeout(fn, ms) { const id = ++serial; timers.set(id, { fn, when: now + ms }); return id; },
        clearTimeout(id) { timers.delete(id); }, addEventListener() {},
        fetch: async (url, init) => {
            calls.push({ url, init });
            if (options.fetch) return options.fetch(url, init, calls.length);
            return response({ data: { onLessonClassrooms: [] } });
        },
    };
    window.window = window; window.top = options.child ? {} : window;
    vm.createContext(window);
    vm.runInContext(source.replace('    init();', `window.api = {
        parseAutoJoinLessons, loadAutoJoinSettings, applyAutoJoinSettings, runAutoJoinCheck,
        autoJoinState, STATE, AUTO_JOIN_SETTINGS_KEY,
        settings: () => autoJoinSettings, setQuiz: value => { quizSettings = { ...quizSettings, ...value }; },
    };`), window);
    const api = window.api;
    const advance = async ms => {
        now += ms;
        for (const [id, timer] of [...timers]) if (timers.has(id) && timer.when <= now) {
            timers.delete(id); timer.fn();
        }
        for (let i = 0; i < 16; i++) await new Promise(resolve => setImmediate(resolve));
    };
    return { ...api, window, calls, navigations, openedTabs, timers, now: () => now, advance,
        enable: (value = {}) => api.applyAutoJoinSettings({ enabled: true, interval: 5, classroomIds: '', expiresAt: 0, ...value }) };
}
function response(body, status = 200, url = '') {
    return { ok: status >= 200 && status < 300, status, url, text: async () => JSON.stringify(body) };
}
const live = (lessonId = '123', classroomId = '456') => ({ data: { onLessonClassrooms: [{ lessonId, classroomId, classroomName: 'Math' }] } });
const openLesson = (id = '123') => ({ url: 'https://pro.yuketang.cn/lesson/fullscreen/v3/' + id, active: true });

test('auto-join defaults off and normalizes reference response shapes including missing status', async () => {
    const h = harness();
    assert.equal(h.loadAutoJoinSettings().enabled, false);
    await h.runAutoJoinCheck();
    assert.equal(h.calls.length, 0);
    for (const payload of [live(), { result: [{ lesson_id: '123', classroom_id: '456', status: '1' }] },
        { data: { on_lesson_classrooms: [{ id: '123' }] } }]) {
        assert.equal(h.parseAutoJoinLessons(payload)[0].lessonId, '123');
    }
    assert.equal(h.parseAutoJoinLessons({ data: [{ lessonId: '../login' }, { lessonId: 9007199254740992 }] }).length, 0);
    assert.throws(() => h.parseAutoJoinLessons({ code: 401, data: [] }), /401/);
});

test('auto-join settings reject invalid intervals, IDs and dates before starting requests', () => {
    const h = harness();
    for (const input of [{ interval: 0 }, { interval: 301 }, { classroomIds: '../other' }, { expiresAt: NaN }]) {
        assert.throws(() => h.enable(input));
    }
    assert.equal(h.calls.length, 0); assert.equal(h.settings().enabled, false);
});

test('classroom filters accept ASCII and Chinese commas and whitespace, removing duplicate IDs', () => {
    const h = harness();
    h.enable({ classroomIds: ' 1919809，1919810\uff0c1919811 1919809\t1919812\n1919813 ' });
    assert.equal(h.settings().classroomIds, '1919809, 1919810, 1919811, 1919812, 1919813');
});

test('homepage discovery opens one new tab and keeps polling while the lesson is live', async () => {
    const h = harness({ fetch: async () => response(live()) }); h.enable();
    await h.advance(0);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].url, 'https://pro.yuketang.cn/api/v3/classroom/on-lesson');
    assert.equal(h.calls[0].init.credentials, 'include');
    assert.deepEqual(h.openedTabs, [openLesson()]);
    await h.advance(5000);
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.openedTabs, [openLesson()]);
    assert.deepEqual(h.navigations, []);
});

test('fallback gateways are queried sequentially and repeated empty responses keep polling', async () => {
    const h = harness({ fetch: async (_url, _init, count) => count % 3 === 1
        ? response({}, 404) : response({ result: [] }) });
    h.enable(); await h.advance(0);
    assert.equal(h.calls.length, 3);
    assert.match(h.calls[1].url, /\/mooc-api\/v1\/lms\/classroom\/on-lesson$/);
    assert.match(h.calls[2].url, /\/apiv3\/classroom\/on-lesson$/);
    await h.advance(5000);
    assert.equal(h.calls.length, 6); assert.equal(h.openedTabs.length, 0);
});

test('multiple live classrooms require a filter; the classroom filter chooses the target', async () => {
    const body = { data: { onLessonClassrooms: [live().data.onLessonClassrooms[0],
        { lessonId: '789', classroomId: '999', title: 'Physics' }] } };
    const h = harness({ fetch: async () => response(body) }); h.enable(); await h.advance(0);
    assert.equal(h.openedTabs.length, 0); assert.match(h.autoJoinState.message, /多个/);
    h.enable({ classroomIds: '999' }); await h.advance(0);
    assert.deepEqual(h.openedTabs, [openLesson('789')]);
});

test('opening a separate classroom tab leaves homepage downloads and unsaved files running', async () => {
    const h = harness({ fetch: async () => response(live()) });
    h.STATE.isProcessing = true;
    h.STATE.readyFiles.set('pending', {});
    h.enable(); await h.advance(0);
    assert.deepEqual(h.openedTabs, [openLesson()]);
    assert.equal(h.STATE.isProcessing, true);
    assert.equal(h.STATE.readyFiles.has('pending'), true);
    assert.deepEqual(h.navigations, []);
});

test('a session-only AI key postpones auto-entry until it can be used in the classroom tab', async () => {
    const h = harness({ fetch: async () => response(live()) });
    h.setQuiz({ enabled: true, mode: 'ai-auto', apiKey: 'session-only', rememberKey: false });
    h.enable(); await h.advance(0);
    assert.equal(h.openedTabs.length, 0);
    h.setQuiz({ rememberKey: true });
    await h.advance(5000);
    assert.deepEqual(h.openedTabs, [openLesson()]);
});

test('only top-level homepage monitors; classroom pages never get replaced', async () => {
    for (const options of [{ child: true }, { url: 'https://pro.yuketang.cn/lesson/fullscreen/v3/999' },
        { url: 'https://pro.yuketang.cn/v2/web/student-lesson-report/1/2/3' }, { url: 'https://pro.yuketang.cn/login' }]) {
        const h = harness({ ...options, fetch: async () => response(live()) });
        h.enable(); await h.advance(0); assert.equal(h.calls.length, 0); assert.equal(h.openedTabs.length, 0);
    }
});

test('expiry and stopping during a request prevent late navigation', async () => {
    let finish;
    const h = harness({ fetch: () => new Promise(resolve => { finish = resolve; }) });
    h.enable({ expiresAt: h.now() + 1000 }); await h.advance(0);
    await h.advance(1000); finish(response(live())); await h.advance(0);
    assert.equal(h.openedTabs.length, 0); assert.equal(h.settings().enabled, false);
    const stopped = harness({ fetch: () => new Promise(resolve => { finish = resolve; }) });
    stopped.enable(); await stopped.advance(0);
    stopped.enable({ enabled: false }); finish(response(live())); await stopped.advance(0);
    assert.equal(stopped.openedTabs.length, 0);
});

test('homepages share which live lessons were opened, and can reenter after a lesson ends', async () => {
    const shared = storage();
    let body = live();
    const fetch = async () => response(body);
    const a = harness({ storage: shared, fetch });
    const b = harness({ storage: shared, fetch });
    a.enable(); b.enable();
    await Promise.all([a.advance(0), b.advance(0)]);
    assert.deepEqual([...a.openedTabs, ...b.openedTabs], [openLesson()]);

    body = live('777', '999');
    b.enable({ classroomIds: '456' });
    await b.advance(0);
    assert.match(b.autoJoinState.message, /等待所选班级开课/);

    body = live();
    await b.advance(5000);
    assert.deepEqual([...a.openedTabs, ...b.openedTabs], [openLesson(), openLesson()]);
    await a.advance(60000);
    assert.equal(a.openedTabs.length + b.openedTabs.length, 2);
});

test('a failed poll or filter change does not reset entry for a still-live lesson', async () => {
    let status = 200;
    const h = harness({ fetch: async () => response(live(), status) });
    h.enable(); await h.advance(0);
    status = 503;
    await h.advance(5000);
    assert.match(h.autoJoinState.message, /检测失败/);
    status = 200;
    h.enable({ classroomIds: '999' }); await h.advance(0);
    assert.match(h.autoJoinState.message, /等待所选班级开课/);
    h.enable({ classroomIds: '456' }); await h.advance(0);
    assert.deepEqual(h.openedTabs, [openLesson()]);
});

test('an older empty poll cannot clear another homepage’s newer live observation', async () => {
    const shared = storage();
    let resolveFirst;
    const older = harness({ storage: shared, fetch: (_url, _init, count) => count === 1
        ? new Promise(resolve => { resolveFirst = resolve; })
        : response({ data: [] }) });
    older.enable(); await older.advance(0);

    const newer = harness({ storage: shared, fetch: async () => response(live()) });
    newer.enable(); await newer.advance(10);
    assert.deepEqual(newer.openedTabs, [openLesson()]);

    resolveFirst(response({ data: [] }));
    await older.advance(20);
    await newer.advance(5000);
    assert.deepEqual(newer.openedTabs, [openLesson()]);
});

test('failed tab opens can be retried during the same live period', async () => {
    let fail = true;
    const h = harness({ fetch: async () => response(live()), openTab() {
        if (fail) throw new Error('open failed');
    } });
    h.enable(); await h.advance(0);
    assert.equal(h.openedTabs.length, 0);
    assert.match(h.autoJoinState.message, /open failed/);
    fail = false;
    await h.advance(10000);
    assert.deepEqual(h.openedTabs, [openLesson()]);
});

test('authentication errors stop monitoring and redirects outside the API are rejected', async () => {
    const h = harness({ fetch: async () => response({}, 401) }); h.enable(); await h.advance(0);
    assert.equal(h.calls.length, 3); assert.equal(h.settings().enabled, false); assert.match(h.autoJoinState.message, /登录/);
    const bad = harness({ fetch: async () => response(live(), 200, 'https://evil.test/api/v3/classroom/on-lesson') });
    bad.enable(); await bad.advance(0); assert.equal(bad.openedTabs.length, 0);
});

test('a legacy gateway authentication error cannot override a valid empty primary response', async () => {
    const h = harness({ fetch: async (_url, _init, count) => count === 1
        ? response({ data: { onLessonClassrooms: [] } }) : response({}, 401) });
    h.enable(); await h.advance(0);
    assert.equal(h.settings().enabled, true); assert.equal(h.openedTabs.length, 0);
    assert.equal(h.autoJoinState.message, '等待开课');
});

test('polling does not overlap and entry is rechecked after route or AI key changes', async () => {
    for (const change of ['route', 'key']) {
        let finish;
        const h = harness({ fetch: () => new Promise(resolve => { finish = resolve; }) });
        h.enable(); await h.advance(0); await h.runAutoJoinCheck(); assert.equal(h.calls.length, 1);
        if (change === 'route') h.window.location.pathname = '/lesson/fullscreen/v3/other';
        else h.setQuiz({ enabled: true, mode: 'ai-auto', apiKey: 'session-only', rememberKey: false });
        finish(response(live())); await h.advance(0); assert.equal(h.openedTabs.length, 0);
    }
});

test('request timeouts abort and back off without overlapping polls', async () => {
    const h = harness({ fetch: (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }) });
    h.enable(); await h.advance(0);
    await h.advance(10000); await h.advance(10000); await h.advance(10000);
    assert.equal(h.calls.length, 3); assert.equal(h.autoJoinState.busy, false);
    assert.match(h.autoJoinState.message, /检测失败/);
    await h.advance(9999); assert.equal(h.calls.length, 3);
    await h.advance(1); assert.equal(h.calls.length, 4);
});
