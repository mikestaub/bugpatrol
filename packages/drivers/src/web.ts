import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ConfigError, InfrastructureError, sha256 } from '@bugpatrol/core';
import { PROBE_SOURCE, type ScreenSnapshot } from '@bugpatrol/invariants';
import { type Browser, type BrowserContext, type CDPSession, chromium, errors, type Page } from 'playwright';
import { observeDom, observeVisibleText, resolveTarget, stepFor } from './dom.js';
import { guardBrowser, type ReadOnlyOptions } from './readonly.js';
import { sampleFile } from './samples.js';
import type { AccessibilityNode, ActResult, Driver, DriverAction, Observation, UiElement } from './types.js';
import { encodeFrames, type Frame, hasFfmpeg } from './video.js';

/**
 * Why the web driver cannot launch its browser: Playwright looks for its own
 * Chromium build, so the install command names the pinned Playwright version.
 */
export function chromiumProblem(): string | undefined {
  const executable = chromium.executablePath();
  if (existsSync(executable)) return undefined;
  // Not createRequire: the npm bundle declares that name in its banner.
  const manifest = fileURLToPath(import.meta.resolve('playwright/package.json'));
  const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version: string };
  return `Chromium for Playwright ${version} is not installed (no ${executable}). Run: PLAYWRIGHT_SKIP_BROWSER_GC=1 npx -y playwright@${version} install chromium`;
}

export type WebOptions = {
  url: string;
  /** The page's size in CSS pixels; a screenshot has `deviceScaleFactor` (default 1) image pixels to each. */
  viewport: { width: number; height: number; deviceScaleFactor?: number };
  /** Hides setup captures and secrets in what the driver reports, such as a connect URL that carries a token. */
  redact?: (value: string) => string;
  headless?: boolean;
  /** Origins besides the app's own that the explorer may be on, e.g. a sign-in provider. */
  allowedOrigins?: string[];
  /** What Bugpatrol holds back (read-only mode, `app.connect.deny`): such a request is aborted and logged. */
  readOnly?: ReadOnlyOptions;
  /** How long the first page load may take, for a dev server that builds the app on its first request. */
  loadTimeoutMs?: number;
  /** Cookies the browser starts with, set for the app's origin. */
  cookies?: Record<string, string>;
  /** A Playwright storage state file the browser starts with. */
  storageState?: string;
  /** Accept a self-signed HTTPS certificate: for an app on a loopback address. */
  acceptSelfSignedCertificate?: boolean;
  /** The app's own window, by URL, when the app keeps other windows open beside it: no other page is driven. */
  window?: RegExp;
};

/**
 * Whether the explorer may `open` this URL: the app's own origin, or one the
 * config allows. A `file:` or other opaque-origin app (Electron) may open
 * pages in its own directory. Every other scheme (`file:`, `data:`,
 * `javascript:`, `chrome:`) is refused, so `open` cannot read the host.
 */
export function openAllowed(url: URL, home: URL, allowedOrigins: string[] = []): boolean {
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    return (
      url.origin === home.origin ||
      allowedOrigins.some((origin) => URL.canParse(origin) && new URL(origin).origin === url.origin)
    );
  }
  if (home.origin !== 'null' || url.protocol !== home.protocol || url.host !== home.host) return false;
  return url.pathname.startsWith(home.pathname.slice(0, home.pathname.lastIndexOf('/') + 1));
}

type TargetResult = { degraded: boolean; element?: UiElement };

/** Playwright's own navigation limit, which applies when the config sets none. */
const DEFAULT_LOAD_TIMEOUT_MS = 30_000;

/** How long a sign-in hand-off at the connect URL may take to send the app on (see `awaitHandOff`). */
const HAND_OFF_MS = 15_000;

/** How long a replayed target with a name may take to render before a looser match stands in (see `resolveTarget`). */
const NAMED_TARGET_WAIT_MS = 5000;

/** Browser and CDP drivers share observation and action semantics across startup modes. */
export class WebDriver implements Driver {
  readonly platform: 'web' | 'electron' | 'api' = 'web';
  protected browser?: Browser;
  protected context?: BrowserContext;
  protected page?: Page;
  /** The app's first page: the origin that the explorer stays on. */
  protected home?: URL;
  /** The last page on an allowed origin, for a page with no history to go back through. */
  private lastInApp?: string;
  /** Pages outside the app that `observe` went back from, for the next observation. */
  private readonly leftApp: string[] = [];
  protected lastObservation?: Observation;
  private readonly errors = new Map<Page, string[]>();
  private readonly failures = new Map<Page, string[]>();
  private readonly dialogs = new Map<Page, string[]>();
  /** How the next native dialog is answered: set by a tap and used up by the dialog, so a confirm that opens late still gets it. */
  private dialogAnswer: 'accept' | 'dismiss' = 'accept';
  private readonly watched = new WeakSet<Page>();
  private recording?: { cdp: CDPSession; page: Page; frames: Frame[] };

  constructor(protected readonly options: WebOptions) {}

  get writes() {
    return this.options.readOnly?.log;
  }

  async connect(): Promise<void> {
    const headless = this.options.headless ?? true;
    // A headless browser draws nothing a patrol needs a GPU for, and on some
    // hosts the GPU process fails to start and every new page then hangs.
    // Self-signed certs are allowed only on loopback hosts via --allow-insecure-localhost
    // instead of context-wide ignoreHTTPSErrors, so remote HTTPS resources keep TLS verification.
    const args = [
      ...(headless ? ['--disable-gpu'] : []),
      ...(this.options.acceptSelfSignedCertificate ? ['--allow-insecure-localhost'] : []),
    ];
    this.browser = await chromium.launch({ headless, args });
    const { readOnly } = this.options;
    const { deviceScaleFactor, ...viewport } = this.options.viewport;
    this.context = await this.browser.newContext({
      viewport,
      deviceScaleFactor,
      reducedMotion: 'reduce',
      ...(this.options.storageState ? { storageState: this.options.storageState } : {}),
      // A service worker's own requests bypass the routes that hold back writes.
      ...(readOnly ? { serviceWorkers: 'block' as const } : {}),
    });
    if (readOnly) await guardBrowser(this.context, readOnly);
    this.context.on('page', (page) => this.watch(page));
    this.home = new URL(this.options.url);
    const cookies = Object.entries(this.options.cookies ?? {});
    if (cookies.length) {
      await this.context.addCookies(cookies.map(([name, value]) => ({ name, value, url: this.home!.origin })));
    }
    this.page = await this.context.newPage();
    this.watch(this.page);
    const { url, loadTimeoutMs, redact = (value: string) => value } = this.options;
    // Playwright's message repeats the URL, which can carry a setup capture, so the
    // error is rebuilt from redacted text and keeps no cause.
    await this.page.goto(url, { timeout: loadTimeoutMs }).catch((error: unknown) => {
      throw new InfrastructureError(
        error instanceof errors.TimeoutError
          ? `The app at ${redact(url)} did not load within ${(loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS) / 1000}s. A dev server that builds the app on the first request can take longer: raise app.connect.loadTimeoutMs`
          : `The app at ${redact(url)} did not load: ${redact(error instanceof Error ? error.message : String(error))}`,
      );
    });
    await this.awaitHandOff(this.page);
    const landed = this.offOrigin(this.page.url());
    if (landed) {
      throw new ConfigError(
        redact(
          `app.connect.url is ${url}, but it redirected to ${landed.href}. Set app.connect.url to the address to test, or add ${landed.origin} to app.connect.allowedOrigins`,
        ),
      );
    }
    this.lastInApp = this.page.url();
  }

  /**
   * A connect URL with a query, such as `/test/login?token=...`, is usually a
   * sign-in hand-off: its page stores the session, then sends the app on by
   * itself. Until it has, the app is not signed in, and an action that loads
   * a page, such as the `open` that starts many routines, cuts the sign-in
   * short and lands on the sign-in screen. So wait, for a while, for the page
   * to leave the URL it loaded at. A connect URL that stays put costs the wait.
   */
  private async awaitHandOff(page: Page): Promise<void> {
    const loaded = page.url();
    if (!URL.canParse(loaded) || !new URL(loaded).search) return;
    await page.waitForURL((url) => url.href !== loaded, { timeout: HAND_OFF_MS }).catch(() => undefined);
    await page.waitForLoadState('load').catch(() => undefined);
  }

  /** The page's URL when it is a website that the explorer may not be on, else undefined. */
  private offOrigin(location: string): URL | undefined {
    if (!URL.canParse(location)) return undefined;
    const url = new URL(location);
    // about:blank, chrome-error: and the like are the browser's own pages, not another site.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return this.home && openAllowed(url, this.home, this.options.allowedOrigins) ? undefined : url;
  }

  /** Goes back into the app when the page left it, and returns where it went. */
  private async stayInApp(page: Page): Promise<URL | undefined> {
    const left = this.offOrigin(page.url());
    if (!left) {
      this.lastInApp = page.url();
      return undefined;
    }
    // Back, not a new load, so the history stays the app's own and `back` cannot land outside it again.
    await page.goBack().catch(() => null);
    if (this.offOrigin(page.url())) await page.goto(this.lastInApp ?? this.home!.href);
    return left;
  }

  protected activePage(): Page {
    if (!this.page) {
      throw new Error('Driver is not connected');
    }
    return this.page;
  }

  protected watch(page: Page): void {
    if (this.watched.has(page)) {
      return;
    }
    this.watched.add(page);
    const errors: string[] = [];
    this.errors.set(page, errors);
    page.on('console', (message) => {
      // The failed requests list has the same failure, with its URL.
      if (message.type() === 'error' && !message.text().startsWith('Failed to load resource:')) {
        errors.push(message.text());
      }
    });
    page.on('pageerror', (error) => errors.push(`${error.name}: ${error.message}`));
    const failures: string[] = [];
    this.failures.set(page, failures);
    const add = (line: string) => {
      if (failures.length < 50) failures.push(this.redact(line));
    };
    page.on('response', (response) => {
      const type = response.request().resourceType();
      if (response.status() >= 400 && ['fetch', 'xhr', 'document'].includes(type)) {
        add(`${response.request().method()} ${response.url()} → ${response.status()}`);
      }
    });
    const dialogs: string[] = [];
    this.dialogs.set(page, dialogs);
    // Unhandled, Playwright dismisses a dialog, so whatever waits on a
    // confirm never runs and looks broken. Accept it by default, and let the
    // tap that opened it choose dismiss when it is testing the cancel path.
    page.on('dialog', (dialog) => {
      const message = dialog.message().replace(/\s+/g, ' ').trim().slice(0, 200);
      const answer = this.dialogAnswer;
      this.dialogAnswer = 'accept';
      if (dialogs.length < 20) dialogs.push(`${dialog.type()} ${JSON.stringify(message)}: ${answer}ed`);
      const response =
        answer === 'accept'
          ? dialog.accept(dialog.type() === 'prompt' ? dialog.defaultValue() : undefined)
          : dialog.dismiss();
      response.catch(() => {});
    });
    page.on('requestfailed', (request) => {
      const reason = request.failure()?.errorText ?? 'failed';
      // A navigation or a new render cancels requests all the time.
      if (/ERR_ABORTED|NS_BINDING_ABORTED|cancelled/i.test(reason)) return;
      if (['fetch', 'xhr', 'document'].includes(request.resourceType()))
        add(`${request.method()} ${request.url()} → ${reason}`);
    });
  }

  private redact(value: string): string {
    return (this.options.redact ?? ((text: string) => text))(value);
  }

  async accessibilitySnapshot(): Promise<AccessibilityNode[]> {
    const page = this.activePage();
    await this.stayInApp(page);
    const cdp = await page.context().newCDPSession(page);
    try {
      // Hidden fields can contribute to a referenced label without appearing as editable in the AX tree.
      // Count the fields under each ancestor ID without copying form values out of the page.
      const countLabelFields = (elements: Element[], ariaFields: boolean) => {
        const counts = new Map<string, number>();
        for (const element of elements) {
          if (element instanceof HTMLInputElement && ['button', 'submit', 'reset', 'image'].includes(element.type))
            continue;
          const nativeValue =
            element instanceof HTMLSelectElement
              ? element.selectedOptions.length > 0
              : element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
                ? Boolean(element.value)
                : (element instanceof HTMLMeterElement && element.hasAttribute('value')) ||
                  (element instanceof HTMLElement && element.isContentEditable && Boolean(element.textContent));
          // Count a field found by both locators only once.
          if (ariaFields ? nativeValue : !nativeValue) continue;
          let ancestor: Element | null = element;
          while (ancestor) {
            if (ancestor.id) counts.set(ancestor.id, (counts.get(ancestor.id) ?? 0) + 1);
            const root = ancestor.getRootNode();
            ancestor =
              ancestor.assignedSlot ?? ancestor.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
          }
        }
        return [...counts];
      };
      const includeHidden = { includeHidden: true };
      const ranges = page
        .getByRole('slider', includeHidden)
        .or(page.getByRole('spinbutton', includeHidden))
        .or(page.getByRole('scrollbar', includeHidden))
        .or(page.getByRole('progressbar', includeHidden))
        .or(page.getByRole('meter', includeHidden));
      const rangeValues = page.locator(
        '[aria-valuetext]:not([aria-valuetext=""]), [aria-valuenow]:not([aria-valuenow=""])',
      );
      const customTextFields = page
        .getByRole('textbox', includeHidden)
        .or(page.getByRole('searchbox', includeHidden))
        .or(page.getByRole('combobox', includeHidden))
        // The custom control can supply its current value as text or an accessible name.
        .and(page.locator(':not(input, textarea, select)'));
      const ariaFields = ranges.and(rangeValues).or(customTextFields);
      const [{ nodes }, editableLabelCounts, ariaLabelCounts, editorDescendants] = await Promise.all([
        cdp.send('Accessibility.getFullAXTree'),
        page
          .locator('input, textarea, select, meter[value], [contenteditable], [aria-valuetext], [aria-valuenow]')
          .evaluateAll(countLabelFields, false),
        ariaFields.evaluateAll(countLabelFields, true),
        page.locator('[contenteditable] [id]').evaluateAll((elements) => {
          const ids = new Set<string>();
          for (const element of elements) {
            // SVG and other non-HTML descendants inherit the nearest HTML ancestor's editing state.
            let htmlAncestor: Element | null = element;
            while (htmlAncestor && !(htmlAncestor instanceof HTMLElement)) htmlAncestor = htmlAncestor.parentElement;
            if (!htmlAncestor?.isContentEditable || !element.textContent) continue;
            const root = element.getRootNode();
            if ((root instanceof Document || root instanceof ShadowRoot) && root.getElementById(element.id) === element)
              ids.add(element.id);
          }
          return [...ids];
        }),
      ]);
      if (this.offOrigin(page.url())) throw new Error('The page left the app during the accessibility snapshot');
      const labelCounts = new Map(editableLabelCounts);
      for (const [id, count] of ariaLabelCounts) labelCounts.set(id, (labelCounts.get(id) ?? 0) + count);
      const editorIds = new Set(editorDescendants);
      const parents = new Map(nodes.map(({ nodeId, parentId }) => [nodeId, parentId]));
      const nodesByDomId = new Map(nodes.map((node) => [node.backendDOMNodeId, node]));
      const listboxes = new Set(nodes.filter(({ role }) => role?.value === 'listbox').map(({ nodeId }) => nodeId));
      const selectedListboxes = new Set<string>();
      for (const node of nodes) {
        if (
          node.role?.value !== 'option' ||
          !node.properties?.some(({ name, value }) => name === 'selected' && value.value === true)
        )
          continue;
        for (let id = node.parentId; id; id = parents.get(id)) {
          if (!listboxes.has(id)) continue;
          selectedListboxes.add(id);
          break;
        }
      }
      const hasEditable = new Map<string, Set<string>>();
      const editableFields = new Set<string>();
      for (const node of nodes) {
        const hasValue = node.value?.value !== undefined && node.value.value !== '';
        const exposesFieldValue =
          node.role?.value === 'combobox' ||
          node.role?.value === 'listbox' ||
          node.properties?.some(({ name }) => name === 'editable' || name === 'settable');
        if (!selectedListboxes.has(node.nodeId) && !(hasValue && exposesFieldValue)) continue;
        editableFields.add(node.nodeId);
        for (let id: string | undefined = node.nodeId; id; id = parents.get(id)) {
          const editable = hasEditable.get(id) ?? new Set<string>();
          editable.add(node.nodeId);
          hasEditable.set(id, editable);
        }
      }
      const insideEditableField = (nodeId: string) => {
        for (let id: string | undefined = nodeId; id; id = parents.get(id)) {
          if (editableFields.has(id)) return true;
        }
        return false;
      };
      const nameSource = (name: (typeof nodes)[number]['name']) =>
        name?.sources?.find(({ superseded, value }) => !superseded && value?.value);
      const relatedNameNodes = (source: ReturnType<typeof nameSource>) =>
        source?.attributeValue?.relatedNodes ??
        source?.nativeSourceValue?.relatedNodes ??
        source?.value?.relatedNodes ??
        [];
      const uncertainLabelTargets = new Set<number>();
      for (const { ignored, name } of nodes) {
        if (ignored) continue;
        const source = nameSource(name);
        if (source?.attribute !== 'aria-labelledby') continue;
        for (const { backendDOMNodeId, idref, text } of relatedNameNodes(source)) {
          if (!idref || !text || editorIds.has(idref) || labelCounts.has(idref)) continue;
          const target = nodesByDomId.get(backendDOMNodeId);
          if (!target || target.ignored || nameSource(target.name)?.value?.value !== text) {
            uncertainLabelTargets.add(backendDOMNodeId);
          }
        }
      }
      // Playwright cannot inspect closed shadow roots. Check the exact AX target and its subtree,
      // since the same ID can also exist in a public DOM root and a host can contribute shadow text.
      const closedShadowTargets = new Set<number>();
      await Promise.all(
        [...uncertainLabelTargets].map(async (backendNodeId) => {
          try {
            const { object } = await cdp.send('DOM.resolveNode', { backendNodeId, objectGroup: 'snapshot-labels' });
            const { result } = await cdp.send('Runtime.callFunctionOn', {
              objectId: object.objectId,
              functionDeclaration: `function () {
                let root = this.getRootNode();
                while (root instanceof ShadowRoot) {
                  if (root.mode === 'closed') return true;
                  root = root.host.getRootNode();
                }
                return false;
              }`,
              returnByValue: true,
            });
            if (result.value === false) {
              const { node } = await cdp.send('DOM.describeNode', { backendNodeId, depth: -1, pierce: true });
              const descendants = [node];
              for (const descendant of descendants) {
                if (descendant.shadowRootType === 'closed') {
                  closedShadowTargets.add(backendNodeId);
                  return;
                }
                descendants.push(...(descendant.children ?? []), ...(descendant.shadowRoots ?? []));
              }
              return;
            }
          } catch {
            // If the reference cannot be resolved, its source is still unknown.
          }
          closedShadowTargets.add(backendNodeId);
        }),
      );
      if (this.offOrigin(page.url())) throw new Error('The page left the app during the accessibility snapshot');
      // Related/contents sources can incorporate a field value even if the named node is not editable.
      return nodes.flatMap(({ nodeId, parentId, ignored, role, name, properties }) => {
        if (role?.value === 'InlineTextBox') return [];
        const source = nameSource(name);
        const editable = properties?.some(({ name }) => name === 'editable');
        const editableContent =
          (source?.type === 'contents' && editable) ||
          (role?.value === 'StaticText' && (editable || insideEditableField(nodeId)));
        const derivedFromEditable =
          source?.type === 'contents'
            ? hasEditable.has(nodeId)
            : relatedNameNodes(source).some(({ backendDOMNodeId, idref, text }) => {
                const target = nodesByDomId.get(backendDOMNodeId);
                if (text && target?.properties?.some(({ name }) => name === 'editable')) {
                  // A reference can use editable text even when the target has no computed name of its own.
                  const targetSource = nameSource(target.name);
                  if (targetSource?.type !== 'attribute' || targetSource.value?.value !== text) return true;
                } else if (text && ((idref && editorIds.has(idref)) || closedShadowTargets.has(backendDOMNodeId))) {
                  // Hidden nodes can omit the AX source. Matching DOM labels do not prove where the name came from.
                  return true;
                } else if (
                  text &&
                  !idref &&
                  source?.attribute === 'aria-labelledby' &&
                  (!target || target.ignored || nameSource(target.name)?.value?.value !== text)
                ) {
                  // Element references set through the DOM can have no ID. Require AX evidence for that name.
                  return true;
                }
                const fields = target && hasEditable.get(target.nodeId);
                const onlySelf = fields?.size === 1 && fields.has(nodeId);
                const domCount = idref ? (labelCounts.get(idref) ?? 0) : 0;
                // A native wrapping label excludes its own field, but may include another DOM field.
                if (source?.nativeSource === 'labelwrapped' && onlySelf && domCount <= 1) return false;
                return domCount > 0 || fields !== undefined;
              });
        return [
          {
            id: nodeId,
            parentId,
            role: String(role?.value ?? 'none'),
            name:
              !ignored && name?.value
                ? editableContent || derivedFromEditable
                  ? '[redacted]'
                  : this.redact(String(name.value))
                : undefined,
          },
        ];
      });
    } finally {
      await cdp.detach().catch(() => {});
    }
  }

  async observe(): Promise<Observation> {
    const page = this.activePage();
    const left = await this.stayInApp(page);
    if (left && this.leftApp.length < 20) this.leftApp.push(this.redact(left.href));
    const context = this.context!;
    for (const candidate of context.pages()) {
      this.watch(candidate);
    }
    const [screenshot, elements, visibleText, title] = await Promise.all([
      page.screenshot({ fullPage: false }),
      observeDom(page),
      observeVisibleText(page),
      page.title(),
    ]);
    await this.captureProbe();
    const windows = await Promise.all(
      context.pages().map(async (candidate, index) => ({
        id: String(index),
        title: await candidate.title().catch(() => ''),
        location: this.redact(candidate.url()),
        active: candidate === page,
      })),
    );
    const size = page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
    const errors = this.errors.get(page) ?? [];
    const redactedVisibleText = visibleText ? this.redact(visibleText) : undefined;
    const observation: Observation = {
      platform: this.platform,
      location: this.redact(page.url()),
      title,
      capture: { kind: 'image', png: screenshot },
      // A PNG's width is the big-endian word at byte 16 of its header.
      viewport: { ...size, scale: screenshot.readUInt32BE(16) / size.width },
      elements,
      ...(redactedVisibleText ? { visibleText: redactedVisibleText } : {}),
      windows,
      volatileRegions: [],
      consoleErrors: errors.splice(0),
      networkErrors: (this.failures.get(page) ?? []).splice(0),
      dialogs: (this.dialogs.get(page) ?? []).splice(0),
      leftApp: this.leftApp.splice(0),
      blockedWrites: this.writes?.drain() ?? [],
      at: new Date().toISOString(),
    };
    this.lastObservation = observation;
    return observation;
  }

  private async tap(page: Page, action: Extract<DriverAction, { kind: 'tap' }>): Promise<TargetResult> {
    const target = action.ref ?? action.locator;
    if (!target) {
      throw new Error('Tap needs a target');
    }
    const resolved = await resolveTarget(page, target, this.lastObservation, NAMED_TARGET_WAIT_MS);
    if (resolved.locator) {
      await resolved.locator.click();
    } else {
      await page.mouse.click(resolved.point!.x, resolved.point!.y);
    }
    return { degraded: resolved.degraded, element: resolved.element };
  }

  private async type(page: Page, action: Extract<DriverAction, { kind: 'type' }>): Promise<TargetResult> {
    const target = action.ref ?? action.locator;
    let result: TargetResult = { degraded: false };
    if (target) {
      const resolved = await resolveTarget(page, target, this.lastObservation, NAMED_TARGET_WAIT_MS);
      result = { degraded: resolved.degraded, element: resolved.element };
      if (resolved.locator) {
        if (action.append) {
          const current = await resolved.locator.inputValue().catch(() => resolved.locator!.textContent());
          await resolved.locator.fill((current ?? '') + action.value);
        } else await resolved.locator.fill(action.value);
      } else {
        await page.mouse.click(resolved.point!.x, resolved.point!.y);
        if (!action.append) {
          await page.keyboard.press('ControlOrMeta+A');
          await page.keyboard.press('Delete');
        }
        await page.keyboard.insertText(action.value);
      }
    } else {
      if (!action.append) {
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.press('Delete');
      }
      await page.keyboard.insertText(action.value);
    }
    if (action.submit) {
      await page.keyboard.press('Enter');
    }
    return result;
  }

  private async scroll(page: Page, action: Extract<DriverAction, { kind: 'scroll' }>): Promise<TargetResult> {
    const target = action.ref ?? action.locator;
    let result: TargetResult = { degraded: false };
    if (target) {
      const resolved = await resolveTarget(page, target, this.lastObservation, NAMED_TARGET_WAIT_MS);
      result = { degraded: resolved.degraded, element: resolved.element };
      // The wheel scrolls whatever is under the pointer, so put the pointer over the target first.
      let point = resolved.point;
      if (resolved.locator) {
        await resolved.locator.scrollIntoViewIfNeeded();
        const box = await resolved.locator.boundingBox();
        if (box) point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      }
      if (point) await page.mouse.move(point.x, point.y);
    }
    const distance = 550;
    const x = action.direction === 'left' ? -distance : action.direction === 'right' ? distance : 0;
    const y = action.direction === 'up' ? -distance : action.direction === 'down' ? distance : 0;
    await page.mouse.wheel(x, y);
    return result;
  }

  /**
   * A file input takes the file directly. Anything else is the control that
   * opens the picker, often a styled button or label over a hidden input:
   * click it and answer the picker.
   */
  private async upload(page: Page, action: Extract<DriverAction, { kind: 'upload' }>): Promise<TargetResult> {
    const target = action.ref ?? action.locator;
    if (!target) {
      throw new Error('Upload needs a target');
    }
    const resolved = await resolveTarget(page, target, this.lastObservation, NAMED_TARGET_WAIT_MS);
    const file = sampleFile(action.file);
    const isInput = resolved.locator
      ? await resolved.locator.evaluate((element) => element instanceof HTMLInputElement && element.type === 'file')
      : false;
    if (isInput) {
      await resolved.locator!.setInputFiles(file);
    } else {
      const chooser = page.waitForEvent('filechooser', { timeout: 5000 }).catch(() => undefined);
      if (resolved.locator) await resolved.locator.click();
      else await page.mouse.click(resolved.point!.x, resolved.point!.y);
      const opened = await chooser;
      if (!opened) throw new Error('No file picker opened; target the file input or the control that opens it');
      await opened.setFiles(file);
    }
    return { degraded: resolved.degraded, element: resolved.element };
  }

  private open(page: Page, action: Extract<DriverAction, { kind: 'open' }>) {
    const url = new URL(action.url, page.url());
    if (!this.home || !openAllowed(url, this.home, this.options.allowedOrigins)) {
      throw new Error(
        `Not opened: ${url.protocol}//${url.host} is not the app. Add the origin to app.connect.allowedOrigins to allow it`,
      );
    }
    return page.goto(url.href);
  }

  private async switchWindow(action: Extract<DriverAction, { kind: 'window' }>): Promise<void> {
    const match = action.match.toLowerCase();
    const pages = this.context!.pages();
    const found = await Promise.all(
      pages.map(async (candidate) => ({
        candidate,
        title: await candidate.title().catch(() => ''),
      })),
    );
    const matching = found.filter(
      ({ candidate, title }) => candidate.url().toLowerCase().includes(match) || title.toLowerCase().includes(match),
    );
    const { window } = this.options;
    const chosen = matching.find(({ candidate }) => !window || window.test(candidate.url()));
    if (!chosen) {
      throw new Error(
        matching.length
          ? `Not switched: ${action.match} is not the app window that app.connect.window names`
          : `Window not found: ${action.match}`,
      );
    }
    const outside = this.offOrigin(chosen.candidate.url());
    if (outside) {
      throw new Error(
        `Not switched: ${outside.origin} is not the app. Add the origin to app.connect.allowedOrigins to allow it`,
      );
    }
    this.page = chosen.candidate;
    await this.page.bringToFront();
  }

  async act(action: DriverAction): Promise<ActResult> {
    if (action.kind === 'request') return { ok: false, error: 'HTTP requests require the API driver' };
    if (action.kind === 'run' || action.kind === 'session')
      return { ok: false, error: 'Commands require the CLI driver' };
    try {
      const page = this.activePage();
      let result: TargetResult = { degraded: false };
      // Only a tap sets the answer, and the next dialog or interaction uses it up: a `wait` for a late confirm keeps it.
      if (action.kind !== 'wait') this.dialogAnswer = action.kind === 'tap' ? (action.dialog ?? 'accept') : 'accept';
      switch (action.kind) {
        case 'tap':
          result = await this.tap(page, action);
          break;
        case 'type':
          result = await this.type(page, action);
          break;
        case 'scroll':
          result = await this.scroll(page, action);
          break;
        case 'press':
          await page.keyboard.press(playwrightKey(action.key));
          break;
        case 'back':
          await page.goBack();
          break;
        case 'open':
          await this.open(page, action);
          break;
        case 'upload':
          result = await this.upload(page, action);
          break;
        case 'wait':
          await page.waitForTimeout(action.ms);
          break;
        case 'window':
          await this.switchWindow(action);
          break;
        case 'viewport':
          await page.setViewportSize({ width: action.width, height: action.height });
          break;
      }
      await this.activePage()
        .waitForLoadState('domcontentloaded', { timeout: 5000 })
        .catch(() => {});
      const left = await this.stayInApp(this.activePage());
      if (left) {
        return {
          ok: false,
          retryable: false,
          error: this.redact(
            `Left the app for ${left.href} and went back. Add ${left.origin} to app.connect.allowedOrigins to allow it`,
          ),
        };
      }
      const fallback = 'locator' in action ? action.locator : undefined;
      return {
        ok: true,
        degraded: result.degraded,
        step: stepFor(action, result.element, fallback),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: this.redact(message).slice(0, 200) };
    }
  }

  async settle(
    options: { timeoutMs?: number; intervalMs?: number } = {},
  ): Promise<{ frames: number; stable: boolean }> {
    const page = this.activePage();
    const timeout = options.timeoutMs ?? 5000;
    const interval = options.intervalMs ?? 150;
    const start = Date.now();
    let previous = '';
    let frames = 0;
    while (Date.now() - start < timeout) {
      const current = sha256(await page.screenshot({ fullPage: false }));
      frames++;
      if (current === previous) {
        return { frames, stable: true };
      }
      previous = current;
      await page.waitForTimeout(interval);
    }
    return { frames, stable: false };
  }

  snapshot(observation: Observation, screenId: string): ScreenSnapshot {
    const probe = this.probe;
    if (!probe) {
      throw new Error('Observe before taking a snapshot');
    }
    return {
      ...probe,
      url: this.redact(probe.url),
      ...(probe.links ? { links: probe.links.map((link) => ({ ...link, href: this.redact(link.href) })) } : {}),
      screenId,
      viewport: {
        name: this.platform === 'web' ? 'window' : 'desktop',
        width: observation.viewport.width,
        height: observation.viewport.height,
        scale: observation.viewport.scale,
      },
      consoleErrors: observation.consoleErrors,
    };
  }

  private probe?: Omit<ScreenSnapshot, 'screenId' | 'viewport' | 'consoleErrors'>;

  protected async captureProbe(): Promise<void> {
    this.probe = (await this.activePage().evaluate(PROBE_SOURCE)) as typeof this.probe;
  }

  /**
   * Records through the CDP screencast of the page, not the video option of
   * Playwright: that option is set when a context opens, and Electron hands
   * over a context that is already open. Chromium draws a frame only when
   * the screen changes, so a still screen costs nothing.
   */
  async startRecording(): Promise<void> {
    if (!hasFfmpeg()) throw new Error('Recording needs ffmpeg on the PATH');
    if (this.recording) throw new Error('A recording is already running');
    const page = this.activePage();
    const cdp = await page.context().newCDPSession(page);
    const frames: Frame[] = [];
    cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
      frames.push({ data: Buffer.from(data, 'base64'), at: Date.now() });
      cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: 1280, maxHeight: 1280 });
    this.recording = { cdp, page, frames };
  }

  async stopRecording(name: string): Promise<string> {
    const recording = this.recording;
    if (!recording) throw new Error('No recording is running');
    this.recording = undefined;
    const end = Date.now();
    await recording.cdp.send('Page.stopScreencast').catch(() => {});
    await recording.cdp.detach().catch(() => {});
    // A window that is not drawn, for example in the background, sends no frame.
    if (!recording.frames.length)
      recording.frames.push({ data: await recording.page.screenshot({ type: 'jpeg' }), at: end });
    const file = `${name}.mp4`;
    await encodeFrames(recording.frames, file, end);
    return file;
  }

  async close(): Promise<void> {
    await this.context?.close();
    await this.browser?.close();
  }
}

const KEY_NAMES: Record<string, string> = {
  enter: 'Enter',
  return: 'Enter',
  esc: 'Escape',
  escape: 'Escape',
  tab: 'Tab',
  space: 'Space',
  backspace: 'Backspace',
  delete: 'Delete',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  cmd: 'Meta',
  command: 'Meta',
  meta: 'Meta',
  ctrl: 'Control',
  control: 'Control',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
};

/**
 * Models write key names loosely ("enter", "cmd+k", "Esc"), and Playwright
 * rejects anything that is not its exact name. Each part of a chord is mapped
 * on its own; anything unknown passes through unchanged.
 */
export function playwrightKey(key: string): string {
  return key
    .split('+')
    .map((part) => KEY_NAMES[part.trim().toLowerCase()] ?? part.trim())
    .join('+');
}
