const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { startFixtureServer } = require('./browser-server.cjs');

const scriptVersion = /^\/\/\s*@version\s+(\S+)\s*$/m.exec(fs.readFileSync(require.resolve('../main.js'), 'utf8'))?.[1];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function parseDiagnosticJsonl(raw) {
    return raw.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

function findBrowser() {
    const candidates = [];
    if (process.env.RC_BROWSER_PATH) candidates.push(process.env.RC_BROWSER_PATH);
    if (process.platform === 'win32') {
        for (const base of [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]) {
            if (!base) continue;
            candidates.push(
                path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
                path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            );
        }
    } else if (process.platform === 'darwin') {
        candidates.push(
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        );
    } else {
        candidates.push(
            '/usr/bin/microsoft-edge',
            '/usr/bin/microsoft-edge-stable',
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
        );
    }
    return candidates.find(candidate => candidate && fs.existsSync(candidate));
}

function waitForDevtoolsEndpoint(browser) {
    return new Promise((resolve, reject) => {
        let output = '';
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error(`Browser did not expose CDP in time.\n${output}`));
        }, 15000);
        const cleanup = () => {
            clearTimeout(timer);
            browser.stderr.off('data', onData);
            browser.off('exit', onExit);
        };
        const onData = chunk => {
            output += chunk.toString();
            const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(output);
            if (!match) return;
            cleanup();
            resolve(match[1]);
        };
        const onExit = (code, signal) => {
            cleanup();
            reject(new Error(`Browser exited before CDP became ready (code=${code}, signal=${signal}).\n${output}`));
        };
        browser.stderr.on('data', onData);
        browser.once('exit', onExit);
    });
}

async function createPageTarget(devtoolsUrl, pageUrl) {
    const endpoint = new URL(devtoolsUrl);
    endpoint.protocol = 'http:';
    const targetUrl = new URL('/json/new', endpoint);
    targetUrl.searchParams.set('url', pageUrl);
    const response = await fetch(targetUrl, { method: 'PUT' });
    if (!response.ok) throw new Error(`Could not create browser target: HTTP ${response.status}`);
    const target = await response.json();
    if (!target.webSocketDebuggerUrl) throw new Error('Browser target has no WebSocket URL');
    return target.webSocketDebuggerUrl;
}

class CdpClient {
    constructor(url) {
        this.url = url;
        this.nextId = 1;
        this.pending = new Map();
        this.listeners = new Map();
        this.socket = null;
    }

    async connect() {
        this.socket = new WebSocket(this.url);
        this.socket.addEventListener('message', event => this.onMessage(String(event.data)));
        this.socket.addEventListener('close', () => {
            for (const { reject } of this.pending.values()) reject(new Error('CDP socket closed'));
            this.pending.clear();
        });
        await new Promise((resolve, reject) => {
            this.socket.addEventListener('open', resolve, { once: true });
            this.socket.addEventListener('error', () => reject(new Error('Could not connect to CDP')), { once: true });
        });
    }

    on(method, listener) {
        const entries = this.listeners.get(method) || [];
        entries.push(listener);
        this.listeners.set(method, entries);
        return () => this.listeners.set(method, (this.listeners.get(method) || []).filter(fn => fn !== listener));
    }

    onMessage(raw) {
        const message = JSON.parse(raw);
        if (message.id) {
            const pending = this.pending.get(message.id);
            if (!pending) return;
            this.pending.delete(message.id);
            if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
            else pending.resolve(message.result || {});
            return;
        }
        for (const listener of this.listeners.get(message.method) || []) listener(message.params || {});
    }

    send(method, params = {}) {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP is not connected'));
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject, method });
            this.socket.send(JSON.stringify({ id, method, params }));
        });
    }

    async evaluate(expression) {
        const response = await this.send('Runtime.evaluate', {
            expression,
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
        });
        if (response.exceptionDetails) {
            const detail = response.exceptionDetails.exception?.description || response.exceptionDetails.text;
            throw new Error(`Page evaluation failed: ${detail}`);
        }
        return response.result?.value;
    }

    close() {
        this.socket?.close();
    }
}

async function waitFor(probe, label, timeout = 8000) {
    const deadline = Date.now() + timeout;
    let lastError;
    while (Date.now() < deadline) {
        try {
            const value = typeof probe === 'function' ? await probe() : await probe;
            if (value) return value;
        } catch (err) {
            lastError = err;
        }
        await delay(50);
    }
    throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

function frameDocumentExpression(depth) {
    return `(() => {
        let doc = document;
        for (let i = 0; i < ${depth}; i++) {
            const frame = doc.getElementById('course-frame');
            if (!frame || !frame.contentDocument) throw new Error(\`Course frame \${i + 1} is unavailable\`);
            doc = frame.contentDocument;
        }
        return doc;
    })()`;
}

async function clickInFrame(cdp, depth, id) {
    const doc = frameDocumentExpression(depth);
    const clicked = await cdp.evaluate(`(() => {
        const element = (${doc}).getElementById(${JSON.stringify(id)});
        if (!element) return false;
        element.click();
        return true;
    })()`);
    assert.equal(clicked, true, `Expected #${id} in frame depth ${depth}`);
}

async function waitForText(cdp, selector, expected, timeout) {
    return waitFor(() => cdp.evaluate(`(document.querySelector(${JSON.stringify(selector)})?.textContent || '').includes(${JSON.stringify(expected)})`), `${selector} to contain ${expected}`, timeout);
}

async function closeBrowser(browser, cdp) {
    try { await Promise.race([cdp?.send('Browser.close'), delay(1000)]); } catch (err) {}
    if (browser && browser.exitCode === null) browser.kill();
    if (browser && browser.exitCode === null) {
        await Promise.race([
            new Promise(resolve => browser.once('exit', resolve)),
            delay(3000),
        ]);
    }
}

async function removeProfile(profileDir) {
    for (let attempt = 0; attempt < 8; attempt++) {
        try {
            await fsp.rm(profileDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
            return;
        } catch (err) {
            await delay(150);
        }
    }
}

test('headless browser fixture covers userscript injection and classroom flows', { timeout: 120000 }, async t => {
    if (typeof WebSocket !== 'function') {
        t.skip('Node.js 22 or newer is required for the built-in CDP WebSocket client');
        return;
    }
    const browserPath = findBrowser();
    if (!browserPath) {
        t.skip('Microsoft Edge or Google Chrome was not found; set RC_BROWSER_PATH to run this test');
        return;
    }

    const fixture = await startFixtureServer();
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rc-browser-test-'));
    let browser;
    let cdp;
    const runtimeErrors = [];
    const consoleErrors = [];
    try {
        browser = spawn(browserPath, [
            '--edge-skip-compat-layer-relaunch',
            '--headless=new',
            '--disable-gpu',
            '--disable-extensions',
            '--disable-background-networking',
            '--disable-component-update',
            '--disable-default-apps',
            '--disable-sync',
            '--no-first-run',
            '--no-default-browser-check',
            '--remote-debugging-port=0',
            '--remote-allow-origins=*',
            `--user-data-dir=${profileDir}`,
            'about:blank',
        ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });

        const devtoolsUrl = await waitForDevtoolsEndpoint(browser);
        const pageSocket = await createPageTarget(devtoolsUrl, 'about:blank');
        cdp = new CdpClient(pageSocket);
        await cdp.connect();
        cdp.on('Runtime.exceptionThrown', event => {
            runtimeErrors.push(event.exceptionDetails?.exception?.description || event.exceptionDetails?.text || 'Unknown page exception');
        });
        cdp.on('Runtime.consoleAPICalled', event => {
            if (event.type === 'error') consoleErrors.push(event.args?.map(arg => arg.value || arg.description || '').join(' '));
        });
        await cdp.send('Runtime.enable');
        await cdp.send('Page.enable');
        await cdp.send('Page.navigate', { url: fixture.url });

        await waitFor(() => cdp.evaluate(`document.readyState === 'complete'`), 'fixture document to load');
        await waitFor(() => cdp.evaluate(`!!document.getElementById('rc-panel-container')`), 'top-level panel injection').catch(err => {
            throw new Error(`${err.message}\nRuntime errors: ${JSON.stringify(runtimeErrors)}\nConsole errors: ${JSON.stringify(consoleErrors)}`);
        });
        await waitFor(() => cdp.evaluate(`(() => {
            const first = document.getElementById('course-frame')?.contentDocument;
            const second = first?.getElementById('course-frame')?.contentDocument;
            return first?.readyState === 'complete' && second?.readyState === 'complete';
        })()`), 'nested classroom frames');

        const panelCounts = await cdp.evaluate(`(() => {
            const counts = [];
            const visit = doc => {
                counts.push(doc.querySelectorAll('#rc-panel-container').length);
                for (const frame of doc.querySelectorAll('iframe')) {
                    if (frame.contentDocument) visit(frame.contentDocument);
                }
            };
            visit(document);
            return counts;
        })()`);
        assert.deepEqual(panelCounts, [1, 0, 0]);
        assert.ok(scriptVersion, 'Userscript metadata must declare a version');
        assert.equal(await cdp.evaluate(`document.getElementById('rc-script-version').textContent`), scriptVersion,
            'Panel version must match the installed userscript metadata');

        await clickInFrame(cdp, 0, 'login');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-panel-container').style.display === 'none'`), 'QR overlay to hide panel');
        await clickInFrame(cdp, 0, 'login');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-panel-container').style.display === 'flex'`), 'panel after closing QR overlay');
        await clickInFrame(cdp, 0, 'spa-login');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-panel-container').style.display === 'none'`), 'SPA login route to hide panel');
        await clickInFrame(cdp, 0, 'spa-course');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-panel-container').style.display === 'flex'`), 'panel after SPA course route');

        await clickInFrame(cdp, 0, 'duplicate');
        await delay(250);
        assert.equal(await cdp.evaluate(`document.querySelectorAll('#rc-panel-container').length`), 1, 'duplicate injection must remain idempotent');

        await clickInFrame(cdp, 2, 'capture');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-pending-total').textContent === '1'`), 'fetch courseware capture in a nested frame');
        await clickInFrame(cdp, 2, 'capture-direct-ppt');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-pending-total').textContent === '2'`), 'first direct PPT capture');
        await clickInFrame(cdp, 2, 'capture-direct-ppt-2');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-pending-total').textContent === '3'`), 'second direct PPT capture');
        await clickInFrame(cdp, 2, 'capture-video');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-pending-total').textContent === '4'`), 'video source capture');
        assert.equal(await cdp.evaluate(`document.querySelectorAll('#rc-pending-list .rc-pending-item').length`), 4);
        assert.match(await cdp.evaluate(`document.getElementById('rc-pending-list').textContent`), /\[课件\][\s\S]*\[录播\]/);

        const checkbox = await cdp.evaluate(`(() => {
            const input = document.querySelector('#rc-pending-list input[type="checkbox"]');
            const style = getComputedStyle(input);
            const rect = input.getBoundingClientRect();
            return { appearance: style.appearance, width: rect.width, height: rect.height };
        })()`);
        assert.notEqual(checkbox.appearance, 'none');
        assert.ok(checkbox.width >= 12 && checkbox.height >= 12, `Checkbox is too small: ${JSON.stringify(checkbox)}`);

        await cdp.evaluate(`document.querySelector('#rc-pending-list input[type="checkbox"]').click()`);
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-pending-checked').textContent === '3'`), 'individual checkbox deselection');
        await clickInFrame(cdp, 0, 'rc-btn-deselect-all');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-pending-checked').textContent === '0'`), 'deselect all');
        await clickInFrame(cdp, 0, 'rc-btn-select-all');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-pending-checked').textContent === '4'`), 'select all');
        await cdp.evaluate(`document.querySelector('#rc-pending-list input[type="checkbox"]').click()`);
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-btn-download').textContent.includes('3')`), 'download button count');

        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true });
        await waitFor(() => cdp.evaluate(`window.innerWidth === 320`), 'mobile viewport');
        const mobilePanel = await cdp.evaluate(`(() => {
            const rect = document.getElementById('rc-panel-container').getBoundingClientRect();
            return { left: rect.left, right: rect.right, width: rect.width, viewport: innerWidth };
        })()`);
        assert.ok(mobilePanel.left >= 0 && mobilePanel.right <= mobilePanel.viewport + 0.5, `Panel overflows mobile viewport: ${JSON.stringify(mobilePanel)}`);
        await cdp.send('Emulation.clearDeviceMetricsOverride');

        await clickInFrame(cdp, 0, 'network-success');
        await clickInFrame(cdp, 0, 'rc-btn-download');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-pending-total').textContent === '1' && document.getElementById('rc-pending-checked').textContent === '0'`), 'selected jobs to leave pending list').catch(async err => {
            const state = await cdp.evaluate(`({
                pending: document.getElementById('rc-pending-total').textContent,
                checked: document.getElementById('rc-pending-checked').textContent,
                button: document.getElementById('rc-btn-download').textContent,
                disabled: document.getElementById('rc-btn-download').disabled,
                logs: document.getElementById('rc-panel-log').textContent,
                network: document.getElementById('network-success').checked,
            })`);
            throw new Error(`${err.message}\nState: ${JSON.stringify(state)}\nRuntime errors: ${JSON.stringify(runtimeErrors)}`);
        });
        await waitFor(() => cdp.evaluate(`window.fixtureDiagnostics.saveRequests() >= 1`), 'first save request', 15000);
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-unsaved-count').textContent === '3'`), 'all downloaded files to wait for save confirmation');
        await clickInFrame(cdp, 0, 'save-failure');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-completed-count').textContent === '0'`), 'failed save to remain unconfirmed');
        await waitFor(() => cdp.evaluate(`window.fixtureDiagnostics.saveRequests() >= 2`), 'second save request', 15000);
        await clickInFrame(cdp, 0, 'save-success');
        await waitFor(() => cdp.evaluate(`window.fixtureDiagnostics.saveRequests() >= 3`), 'third save request', 15000);
        await clickInFrame(cdp, 0, 'save-success');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-completed-count').textContent === '2' && document.getElementById('rc-unsaved-count').textContent === '1'`), 'confirmed and retained saves');
        const retried = await cdp.evaluate(`(() => {
            const button = [...document.querySelectorAll('#rc-save-list button')].find(item => item.textContent.includes('重试保存'));
            if (!button) return false;
            button.click();
            return true;
        })()`);
        assert.equal(retried, true, 'A failed export should expose a retry button');
        await waitFor(() => cdp.evaluate(`window.fixtureDiagnostics.saveRequests() >= 4`), 'retry save request', 15000);
        await clickInFrame(cdp, 0, 'save-success');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-completed-count').textContent === '3' && document.getElementById('rc-unsaved-count').textContent === '0'`), 'retry to confirm all files');

        await clickInFrame(cdp, 0, 'rc-tab-answer');
        const aiTestUi = await cdp.evaluate(`(() => ({
            hasButton: Boolean(document.getElementById('rc-quiz-test')),
            hasCostWarning: [...document.querySelectorAll('#rc-answer-view .rc-help')]
                .some(item => item.textContent.includes('可能产生 API 费用')),
        }))()`);
        assert.deepEqual(aiTestUi, { hasButton: true, hasCostWarning: true });
        await cdp.evaluate(`(() => {
            document.getElementById('rc-quiz-enabled').click();
            document.getElementById('rc-quiz-mode').value = 'random';
            document.getElementById('rc-quiz-delay').value = '0.1';
            document.getElementById('rc-quiz-form').requestSubmit();
        })()`);
        await waitForText(cdp, '#rc-quiz-status', '已开启', 5000);
        await clickInFrame(cdp, 2, 'quiz-publish');
        await waitForText(cdp, '#rc-quiz-results', '提交成功', 8000);
        const submission = await waitFor(() => cdp.evaluate(`(() => {
            const first = document.getElementById('course-frame')?.contentWindow;
            const inner = first?.document.getElementById('course-frame')?.contentWindow;
            const item = inner?.fixtureSubmissions?.[0];
            return item ? { count: inner.fixtureSubmissions.length, url: item.url, payload: item.payload } : null;
        })()`), 'source-frame quiz submission');
        assert.equal(submission.count, 1);
        assert.equal(submission.url, '/api/v3/lesson/problem/answer');
        assert.match(submission.payload.problemId, /^fixture-/);
        assert.equal(submission.payload.problemType, 1);
        assert.ok(['A', 'B'].includes(submission.payload.result[0]));

        await cdp.evaluate(`(() => {
            window.__rcDiagnosticBlob = null;
            URL.createObjectURL = blob => { window.__rcDiagnosticBlob = blob; return 'blob:diagnostic-test'; };
            HTMLAnchorElement.prototype.click = () => {};
            document.getElementById('rc-log-export-mode').value = 'detail';
            document.getElementById('rc-log-export').click();
        })()`);
        const exported = await waitFor(async () => {
            const raw = await cdp.evaluate(`window.__rcDiagnosticBlob ? window.__rcDiagnosticBlob.text() : ''`);
            return raw ? parseDiagnosticJsonl(raw) : null;
        }, 'diagnostic JSONL export');
        const exportedHeader = exported.find(record => record.type === 'header');
        const exportedSession = exported.find(record => record.type === 'session');
        const exportedEvents = exported.filter(record => record.type === 'event');
        assert.equal(exportedHeader.packageType, 'rain-classroom-plugin-diagnostics');
        assert.equal(exportedHeader.schemaVersion, 3);
        assert.equal(exportedHeader.mode, 'detail');
        assert.equal(exportedSession.data.script.version, scriptVersion);
        assert.ok(exportedEvents.some(event => event.category === 'courseware'));
        assert.ok(exportedEvents.some(event => event.name === 'submission-confirmed'));
        assert.doesNotMatch(JSON.stringify(exported), /test-key/);

        // Diagnostic manager regression coverage follows the export checks.
        await cdp.evaluate(`document.getElementById('rc-log-manage').click()`);
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-log-manager').hidden === false`), 'diagnostic manager to open');
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-log-manager-status').textContent === ''`), 'diagnostic manager to finish loading');
        const managerState = await cdp.evaluate(`({
            sessions: document.getElementById('rc-log-manager-session').options.length,
            currentEvents: Number(document.getElementById('rc-log-manager-current-events').textContent),
            total: document.getElementById('rc-log-manager-total').textContent,
            storage: document.getElementById('rc-log-manager-storage').textContent,
            status: document.getElementById('rc-log-manager-status').textContent,
        })`);
        assert.ok(managerState.sessions >= 1);
        assert.ok(managerState.currentEvents > 0);
        assert.match(managerState.total, /\d+ 个 \/ \d+ 条/);
        assert.match(managerState.storage, /IndexedDB 持久化已启用/);
        assert.equal(managerState.status, '');

        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true });
        await waitFor(() => cdp.evaluate(`window.innerWidth === 320`), 'mobile viewport for diagnostic manager');
        const mobileManager = await cdp.evaluate(`(() => {
            const dialog = document.getElementById('rc-log-manager-dialog');
            const rect = dialog.getBoundingClientRect();
            return {
                left: rect.left, right: rect.right, width: rect.width, viewport: innerWidth,
                horizontalOverflow: dialog.scrollWidth > dialog.clientWidth + 1,
                actionCount: document.querySelectorAll('#rc-log-manager-actions button').length,
            };
        })()`);
        assert.ok(mobileManager.left >= 0 && mobileManager.right <= mobileManager.viewport + 0.5,
            `Diagnostic manager overflows mobile viewport: ${JSON.stringify(mobileManager)}`);
        assert.equal(mobileManager.horizontalOverflow, false);
        assert.equal(mobileManager.actionCount, 4);
        await cdp.send('Emulation.clearDeviceMetricsOverride');
        await cdp.evaluate(`document.getElementById('rc-log-manager-close').click()`);

        // Leave enough time for the 500 ms persistence debounce to commit the final event segment.
        await delay(800);
        await cdp.send('Page.reload', { ignoreCache: true });
        await waitFor(() => cdp.evaluate(`document.readyState === 'complete' && !!document.getElementById('rc-panel-container')`), 'fixture reload with persisted diagnostics');
        await cdp.evaluate(`(() => {
            window.__rcDiagnosticBlob = null;
            URL.createObjectURL = blob => { window.__rcDiagnosticBlob = blob; return 'blob:persisted-diagnostic-test'; };
            HTMLAnchorElement.prototype.click = () => {};
            document.getElementById('rc-log-export-mode').value = 'detail';
            document.getElementById('rc-log-manage').click();
        })()`);
        await waitFor(() => cdp.evaluate(`document.getElementById('rc-log-manager').hidden === false`), 'diagnostic manager after reload');
        await cdp.evaluate(`document.getElementById('rc-log-manager-export').click()`);
        const persistedExport = await waitFor(async () => {
            const raw = await cdp.evaluate(`window.__rcDiagnosticBlob ? window.__rcDiagnosticBlob.text() : ''`);
            return raw ? parseDiagnosticJsonl(raw) : null;
        }, 'diagnostic export after reload');
        const persistedSession = persistedExport.find(record => record.type === 'session');
        const persistedEvents = persistedExport.filter(record => record.type === 'event');
        assert.equal(persistedSession.id, exportedSession.id, 'Reload must continue the same tab session');
        assert.ok(persistedEvents.some(event => event.name === 'submission-confirmed'),
            'Reloaded session must retain events committed before the page reload');

        await cdp.evaluate(`(() => {
            window.confirm = () => true;
            document.getElementById('rc-log-manager-clear').click();
        })()`);
        await waitForText(cdp, '#rc-log-manager-status', '24 小时可恢复区', 8000);
        assert.equal(await cdp.evaluate(`document.getElementById('rc-log-manager-restore').disabled`), false,
            'Soft-deleted diagnostics must be restorable');
        await cdp.evaluate(`document.getElementById('rc-log-manager-restore').click()`);
        await waitForText(cdp, '#rc-log-manager-status', '已恢复', 8000);
        assert.ok(await cdp.evaluate(`document.getElementById('rc-log-manager-session').options.length >= 2`),
            'Restored sessions must appear alongside the newly started current session');

        assert.deepEqual(runtimeErrors, []);
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(await cdp.evaluate(`window.fixtureDiagnostics.errors`), []);
    } finally {
        await closeBrowser(browser, cdp);
        cdp?.close();
        await new Promise(resolve => fixture.server.close(resolve));
        await removeProfile(profileDir);
    }
});

test('auto-join opens one tab per live period and keeps the homepage and prior classroom tabs', { timeout: 60000 }, async t => {
    const browserPath = findBrowser();
    if (!browserPath || typeof WebSocket !== 'function') { t.skip('Requires Edge/Chrome and Node.js 22+'); return; }
    const fixture = await startFixtureServer();
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rc-auto-join-browser-'));
    let browser;
    let cdp;
    let classroom;
    const runtimeErrors = [];
    try {
        browser = spawn(browserPath, [
            '--edge-skip-compat-layer-relaunch',
            '--headless=new', '--disable-gpu', '--disable-extensions', '--disable-background-networking',
            '--disable-popup-blocking',
            '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
            '--remote-allow-origins=*', `--user-data-dir=${profileDir}`, 'about:blank',
        ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
        const endpoint = await waitForDevtoolsEndpoint(browser);
        cdp = new CdpClient(await createPageTarget(endpoint, 'about:blank'));
        await cdp.connect();
        await cdp.send('Runtime.enable');
        await cdp.send('Page.enable');
        cdp.on('Runtime.exceptionThrown', event => runtimeErrors.push(event.exceptionDetails?.text || 'Runtime exception'));
        await cdp.send('Page.navigate', { url: fixture.url + 'v2/web/index' });
        await waitFor(() => cdp.evaluate(`!!document.getElementById('rc-tab-auto-join')`), 'auto-join tab');
        await cdp.evaluate(`document.getElementById('rc-tab-auto-join').click()`);
        assert.equal(await cdp.evaluate(`document.getElementById('rc-auto-join-enabled').checked`), false);
        assert.equal(await cdp.evaluate(`window.fixtureAutoJoin.requests.length`), 0);

        const assertCancelRestoresSettings = async () => {
            const result = await cdp.evaluate(`(() => {
                const field = name => document.getElementById('rc-auto-join-' + name);
                const snapshot = () => ({
                    enabled: field('enabled').checked,
                    interval: field('interval').value,
                    classroomIds: field('classroomIds').value,
                    expiresAt: field('expiresAt').value,
                    stored: localStorage.getItem('fixture-gm-rc_auto_join_settings_v1'),
                    status: field('status').textContent,
                });
                const before = snapshot();
                field('enabled').checked = !before.enabled;
                field('interval').value = '4';
                field('classroomIds').value = 'draft-filter';
                field('expiresAt').value = '2000-01-01T00:00';
                field('cancel').click();
                return { before, after: snapshot() };
            })()`);
            assert.deepEqual(result.after, result.before, 'Cancel must restore applied settings without saving or changing detection status');
        };
        await assertCancelRestoresSettings();
        const actions = await cdp.evaluate(`(() => {
            const stop = document.getElementById('rc-auto-join-stop').getBoundingClientRect();
            const cancel = document.getElementById('rc-auto-join-cancel').getBoundingClientRect();
            return { stopRight: stop.right, stopTop: stop.top, cancelLeft: cancel.left, cancelTop: cancel.top };
        })()`);
        assert.ok(actions.cancelLeft >= actions.stopRight && actions.cancelTop === actions.stopTop,
            'Cancel must appear to the right of Stop on desktop');

        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true });
        const layout = await cdp.evaluate(`(() => {
            const panel = document.getElementById('rc-panel-container');
            const form = document.getElementById('rc-auto-join-form');
            const controls = [...form.querySelectorAll('input, button')].map(el => {
                const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width };
            });
            return { viewport: innerWidth, overflow: panel.scrollWidth > panel.clientWidth + 1, controls };
        })()`);
        assert.equal(layout.overflow, false, `Auto-join panel overflows: ${JSON.stringify(layout)}`);
        assert.ok(layout.controls.every(control => control.left >= 0 && control.right <= layout.viewport && control.width > 0));
        await cdp.send('Emulation.clearDeviceMetricsOverride');

        await cdp.evaluate(`(() => {
            document.getElementById('rc-auto-join-enabled').checked = true;
            document.getElementById('rc-auto-join-interval').value = '5';
            document.getElementById('rc-auto-join-classroomIds').value = '999';
            document.getElementById('rc-auto-join-expiresAt').value = '2000-01-01T00:00';
            document.getElementById('rc-auto-join-form').requestSubmit();
        })()`);
        await waitForText(cdp, '#rc-auto-join-status', '未来的截止时间');
        assert.equal(await cdp.evaluate(`window.fixtureAutoJoin.requests.length`), 0);

        await cdp.evaluate(`(() => {
            document.getElementById('rc-auto-join-expiresAt').value = '2099-01-02T03:04';
            document.getElementById('rc-auto-join-form').requestSubmit();
        })()`);
        await waitForText(cdp, '#rc-auto-join-status', '等待所选班级开课');
        assert.equal(await cdp.evaluate(`window.fixtureAutoJoin.requests.length`), 3);
        assert.equal(await cdp.evaluate(`window.fixtureAutoJoin.requests.every(request => request.credentials === 'include')`), true);
        await assertCancelRestoresSettings();
        const classroomPath = '/lesson/fullscreen/v3/fixture-auto-join';
        const listUrl = new URL('/json/list', endpoint);
        listUrl.protocol = 'http:';
        const classroomTabs = async () => {
            const targets = await (await fetch(listUrl)).json();
            return targets.filter(target => target.type === 'page' && target.url === new URL(classroomPath, fixture.url).href);
        };
        const announceLesson = () => cdp.evaluate(`window.fixtureAutoJoin.setLessons([
            { lessonId: 'fixture-auto-join', classroomId: '999', classroomName: '<Physics>' },
            { lessonId: 'unrelated', classroomId: '888', status: 1 },
        ])`);
        await announceLesson();
        const [firstTab] = await waitFor(async () => {
            const tabs = await classroomTabs();
            return tabs.length === 1 && tabs;
        }, 'first classroom tab');
        classroom = new CdpClient(firstTab.webSocketDebuggerUrl);
        await classroom.connect();
        await waitForText(classroom, '#rc-auto-join-status', '已在课堂内');
        assert.equal(await classroom.evaluate(`window.fixtureAutoJoin.requests.length`), 0, 'Classroom must not poll homepage APIs');
        assert.equal(await classroom.evaluate(`document.getElementById('rc-auto-join-enabled').checked`), true);
        assert.equal(await classroom.evaluate(`document.getElementById('rc-auto-join-classroomIds').value`), '999');
        assert.equal(await cdp.evaluate('location.pathname'), '/v2/web/index');
        const requests = await cdp.evaluate('window.fixtureAutoJoin.requests.length');
        await waitFor(async () => await cdp.evaluate('window.fixtureAutoJoin.requests.length') > requests, 'continued homepage polling');
        assert.deepEqual((await classroomTabs()).map(tab => tab.id), [firstTab.id], 'one tab while the lesson stays live');

        await cdp.evaluate('window.fixtureAutoJoin.setLessons([])');
        await waitForText(cdp, '#rc-auto-join-status', '等待所选班级开课');
        assert.deepEqual((await classroomTabs()).map(tab => tab.id), [firstTab.id], 'the ended classroom tab stays open');

        await announceLesson();
        const reopened = await waitFor(async () => {
            const tabs = await classroomTabs();
            return tabs.length === 2 && tabs;
        }, 'second opening of the same classroom');
        assert.ok(reopened.some(tab => tab.id === firstTab.id), 'the original classroom tab is retained');

        await cdp.evaluate(`document.getElementById('rc-auto-join-stop').click()`);
        assert.equal(await cdp.evaluate(`document.getElementById('rc-auto-join-enabled').checked`), false);
        await assertCancelRestoresSettings();

        await cdp.send('Page.navigate', { url: fixture.url + 'v2/web/index' });
        await waitFor(() => cdp.evaluate(`!!document.getElementById('rc-auto-join-enabled')`), 'homepage after stop');
        assert.equal(await cdp.evaluate(`document.getElementById('rc-auto-join-enabled').checked`), false);
        assert.equal(await cdp.evaluate(`window.fixtureAutoJoin.requests.length`), 0);
        assert.deepEqual(runtimeErrors, []);
    } finally {
        classroom?.close();
        await closeBrowser(browser, cdp);
        cdp?.close();
        await new Promise(resolve => fixture.server.close(resolve));
        await removeProfile(profileDir);
    }
});
