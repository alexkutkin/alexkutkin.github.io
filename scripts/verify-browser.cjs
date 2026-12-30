#!/usr/bin/env node

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("/app/node_modules/@playwright/test");

function parseArgs(args) {
  const result = {};
  for (const arg of args) {
    const match = arg.match(/^--([^=]+)=(.*)$/);
    if (!match) throw new Error(`Expected --name=value, received ${arg}`);
    result[match[1]] = match[2];
  }
  return result;
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function slugOf(articlePath) {
  return articlePath.split("/").filter(Boolean).pop();
}

async function waitForPageMedia(page) {
  await page.evaluate(() => document.fonts.ready);
  for (const image of await page.locator("img").all()) {
    await image.scrollIntoViewIfNeeded();
    await page.waitForFunction((element) => element.complete, await image.elementHandle(), { timeout: 10000 });
  }
  await page.evaluate(() => window.scrollTo(0, 0));
}

async function runFoundation({ browser, baseUrl, artifactDir, report }) {
  const screenshotPath = path.join(artifactDir, "landing-page.png");
  const ariaPath = path.join(artifactDir, "aria-snapshot.txt");
  const appIdentitySelector = process.env.VERIFY_APP_IDENTITY_SELECTOR ?? 'meta[name="application-name"]';
  const headingSelector = process.env.VERIFY_HEADING_SELECTOR ?? "main h1";
  const linkSelector = process.env.VERIFY_LINK_SELECTOR ?? "a[href]";
  const expectedAppName = process.env.VERIFY_EXPECTED_APP_NAME ?? "Alex Kutkin personal site";
  report.selectors = { appIdentitySelector, headingSelector, linkSelector };
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: "light" });
  await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
  const page = await context.newPage();

  try {
    const response = await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 20000 });
    assert.equal(response?.status(), 200, `Expected HTTP 200 at ${baseUrl}`);
    report.actions.push({
      action: "Open the public landing page in Chromium",
      result: { status: response.status(), url: page.url() },
    });

    const appIdentity = page.locator(appIdentitySelector);
    assert.equal(await appIdentity.count(), 1, `Expected one app identity element matching ${appIdentitySelector}`);
    const identityValue = (await appIdentity.getAttribute("content"))?.trim() ?? "";
    assert.equal(identityValue, expectedAppName, `Expected application-name ${JSON.stringify(expectedAppName)}`);
    report.appIdentity = identityValue;
    report.actions.push({ action: "Read the app identity metadata", result: identityValue });

    const title = (await page.title()).trim();
    assert.ok(title.length > 0, "Expected a non-empty document title");
    report.title = title;
    report.actions.push({ action: "Read the document title", result: title });

    const heading = page.locator(headingSelector).first();
    assert.ok(await heading.count(), `Expected a primary heading matching ${headingSelector}`);
    assert.ok(await heading.isVisible(), "Expected the primary heading to be visible");
    const headingText = (await heading.innerText()).trim();
    assert.ok(headingText.length > 0, "Expected the primary heading to contain text");
    report.heading = headingText;
    report.actions.push({ action: "Read the visible primary heading", result: headingText });

    const links = page.locator(linkSelector);
    const focusableLink = await links.evaluateAll((elements) => {
      const isVisible = (element) => {
        const style = window.getComputedStyle(element);
        const box = element.getBoundingClientRect();
        return style.visibility !== "hidden" && style.display !== "none" && box.width > 0 && box.height > 0;
      };
      const index = elements.findIndex((element) => element instanceof HTMLAnchorElement && element.tabIndex >= 0 && isVisible(element));
      if (index < 0) return null;
      const link = elements[index];
      return { index, href: link.href, text: (link.innerText || link.getAttribute("aria-label") || "").trim() };
    });
    assert.ok(focusableLink, `Expected at least one visible, keyboard-focusable link matching ${linkSelector}`);
    const focusTarget = links.nth(focusableLink.index);
    assert.ok(await focusTarget.count(), "Could not resolve the focusable link discovered on the page");
    const focusableCount = await page.locator("a[href],button,input,select,textarea,[tabindex],[contenteditable='true']").evaluateAll((elements) => elements.filter((element) => {
      const style = window.getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return element.tabIndex >= 0 && style.visibility !== "hidden" && style.display !== "none" && box.width > 0 && box.height > 0;
    }).length);
    let reachedLinkByKeyboard = false;
    for (let tab = 0; tab < Math.min(focusableCount + 1, 100); tab += 1) {
      await page.keyboard.press("Tab");
      if (await focusTarget.evaluate((element) => document.activeElement === element)) {
        reachedLinkByKeyboard = true;
        break;
      }
    }
    assert.equal(reachedLinkByKeyboard, true, "Expected keyboard Tab navigation to reach a visible link");
    const focusResult = await focusTarget.evaluate((element) => ({
      href: element.href,
      text: (element.innerText || element.getAttribute("aria-label") || "").trim(),
      activeElement: document.activeElement === element,
    }));
    assert.ok(focusResult.href, "Expected the focused link to have a destination");
    assert.ok(focusResult.text, "Expected the focused link to have a user-facing name");
    report.focusableLink = focusResult;
    report.actions.push({ action: "Tab through the page until a visible link receives focus", result: focusResult });

    const ariaSnapshot = await page.locator("body").ariaSnapshot();
    fs.writeFileSync(ariaPath, `${ariaSnapshot}\n`, "utf8");
    await page.screenshot({ path: screenshotPath, fullPage: true, animations: "disabled" });
    report.screenshot = path.basename(screenshotPath);
    report.ariaSnapshot = path.basename(ariaPath);
    report.status = "passed";
  } catch (error) {
    report.status = "failed";
    report.error = error.stack ?? error.message;
    try {
      const ariaSnapshot = await page.locator("body").ariaSnapshot();
      fs.writeFileSync(ariaPath, `${ariaSnapshot}\n`, "utf8");
    } catch {}
    try {
      await page.screenshot({ path: screenshotPath, fullPage: true, animations: "disabled" });
      report.screenshot = path.basename(screenshotPath);
    } catch {}
    throw error;
  } finally {
    await context.tracing.stop({ path: path.join(artifactDir, "trace.zip") }).catch((error) => {
      report.traceError = error.message;
    });
    await context.close().catch(() => {});
  }
}

async function runSite({ browser, baseUrl, artifactDir, report, expectedArticles }) {
  const screenshotsDir = path.join(artifactDir, "screenshots");
  fs.mkdirSync(screenshotsDir, { recursive: true });
  const ariaPath = path.join(artifactDir, "aria-snapshot.txt");
  const currentYear = String(new Date().getFullYear());
  const expectedAppName = process.env.VERIFY_EXPECTED_APP_NAME ?? "Alex Kutkin personal site";
  const expectedOrigin = "https://alexkutkin.com";
  const pageSize = 10;
  const homePaths = Object.fromEntries(Object.keys(expectedArticles).map((lang) => [
    lang,
    Array.from({ length: Math.max(1, Math.ceil(expectedArticles[lang].length / pageSize)) }, (_, index) => index === 0 ? `/${lang}/` : `/${lang}/${index + 1}/`),
  ]));
  const checks = report.checks;
  const check = (name, passed, detail) => {
    checks.push({ name, passed: Boolean(passed), detail });
  };
  const checkContactSizing = async (target, label) => {
    const links = await target.locator(".home-contacts a").evaluateAll((anchors) => anchors.map((anchor) => ({
      fontSize: getComputedStyle(anchor).fontSize,
      iconWidth: anchor.querySelector("svg").getBoundingClientRect().width,
      width: anchor.getBoundingClientRect().width,
      height: anchor.getBoundingClientRect().height,
    })));
    check(`${label} uses equal text and icon sizes for contacts and profiles`, links.length === 4 && links.every((link) => link.fontSize === links[0].fontSize && link.iconWidth === links[0].iconWidth), JSON.stringify(links));
    check(`${label} gives every contact and profile a target of at least 24px`, links.length === 4 && links.every((link) => link.width >= 24 && link.height >= 24), JSON.stringify(links));
    const introductions = await target.locator(".contact-group").evaluateAll((groups) => groups.map((group) => group.querySelectorAll(".contact-intro").length));
    check(`${label} keeps the introduction only with direct contacts`, introductions.join(",") === "1,0", JSON.stringify(introductions));
  };
  const internalLinks = new Set();
  const consoleMessages = [];
  const pageErrors = [];

  const capture = async (name, target, options = {}) => {
    const file = path.join(screenshotsDir, `${name}.png`);
    await target.screenshot({ path: file, animations: "disabled", ...options });
    report.screenshots.push(path.relative(artifactDir, file).split(path.sep).join("/"));
    return file;
  };

  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    colorScheme: "light",
    locale: "en-US",
  });
  context.on("page", (openedPage) => {
    openedPage.on("pageerror", (error) => pageErrors.push({ url: openedPage.url(), text: error.message }));
  });
  await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
  const page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") consoleMessages.push({ url: page.url(), text: message.text() });
  });

  try {
    const absolute = (route) => new URL(route, baseUrl).href;

    const ruContext = await browser.newContext({ locale: "ru-RU", viewport: { width: 1440, height: 1000 } });
    const ruPage = await ruContext.newPage();
    await ruPage.goto(absolute("/"), { waitUntil: "domcontentloaded" });
    await ruPage.waitForURL("**/ru/", { timeout: 10000 });
    check("root redirect follows the Russian browser language", new URL(ruPage.url()).pathname === "/ru/", ruPage.url());
    await ruContext.close();

    const enContext = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 1000 } });
    const enPage = await enContext.newPage();
    await enPage.goto(absolute("/"), { waitUntil: "domcontentloaded" });
    await enPage.waitForURL("**/en/", { timeout: 10000 });
    check("root redirect falls back to English", new URL(enPage.url()).pathname === "/en/", enPage.url());
    await enContext.close();

    const unknownLanguageContext = await browser.newContext();
    await unknownLanguageContext.addInitScript(() => {
      Object.defineProperty(navigator, "languages", { value: [] });
    });
    const unknownLanguagePage = await unknownLanguageContext.newPage();
    await unknownLanguagePage.goto(absolute("/"), { waitUntil: "domcontentloaded" });
    await unknownLanguagePage.waitForURL("**/en/", { timeout: 10000 });
    check("root redirect falls back to English without browser languages", new URL(unknownLanguagePage.url()).pathname === "/en/", unknownLanguagePage.url());
    await unknownLanguageContext.close();

    const noJsContext = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1440, height: 1000 } });
    const noJsPage = await noJsContext.newPage();
    await noJsPage.goto(absolute("/"), { waitUntil: "domcontentloaded" });
    const noJsLinks = await noJsPage.evaluate(() => [...document.querySelectorAll("main a[href]")].map((link) => link.getAttribute("href")));
    check("root page keeps both locale links without JavaScript", new URL(noJsPage.url()).pathname === "/" && noJsLinks.join(",") === "/en/,/ru/", `${noJsPage.url()} links=${noJsLinks.join(",")}`);
    await noJsContext.close();
    report.actions.push({ action: "Check the root redirect with browser language, saved choice and disabled JavaScript", result: "browser language, saved choice and no-JS fallback exercised" });

    const articlePaths = { en: new Set(), ru: new Set() };
    for (const lang of Object.keys(expectedArticles)) {
      let listedNotes = 0;
      for (const [index, home] of homePaths[lang].entries()) {
        await page.goto(absolute(home), { waitUntil: "domcontentloaded" });
        const firstDate = await page.locator("time[data-format-date]").first().getAttribute("datetime");
        assert.match(firstDate ?? "", /^\d{4}-\d{2}-\d{2}$/);
        const expectedDate = new Intl.DateTimeFormat(lang === "en" ? "en-US" : "ru-RU", { timeZone: "UTC" })
          .format(new Date(`${firstDate}T00:00:00Z`));
        await page.waitForFunction(
          (date) => document.querySelector("time[data-format-date]")?.textContent?.trim() === date,
          expectedDate,
          { timeout: 8000 },
        );
        const listing = await page.evaluate(() => ({
          notes: document.querySelectorAll("ol.note-list > li.note").length,
          date: document.querySelector("time[data-format-date]")?.textContent.trim(),
          pagination: [...document.querySelectorAll(".pagination a")].map((link) => ({
            href: link.getAttribute("href"),
            current: link.getAttribute("aria-current"),
          })),
          links: [...document.querySelectorAll('ol.note-list a[href*="/article/"]')].map((link) => new URL(link.href).pathname),
        }));
        listedNotes += listing.notes;
        const expectedNotes = Math.min(pageSize, expectedArticles[lang].length - index * pageSize);
        check(`${home} lists ${expectedNotes} notes`, listing.notes === expectedNotes, `notes=${listing.notes}`);
        check(`${home} formats the first date as ${expectedDate}`, listing.date === expectedDate, listing.date);
        const expectedPagination = homePaths[lang].length > 1 ? homePaths[lang] : [];
        check(`${home} links every pagination page`, listing.pagination.map((link) => link.href).join(",") === expectedPagination.join(","), JSON.stringify(listing.pagination));
        check(`${home} marks only the current pagination page`, listing.pagination.filter((link) => link.current === "page").map((link) => link.href).join(",") === (expectedPagination.length ? home : ""), JSON.stringify(listing.pagination));
        for (const articlePath of listing.links) articlePaths[lang].add(articlePath);
        if (lang === "en" && index > 0) await capture(`notes-page-${index + 1}`, page, { fullPage: true });
      }
      check(`${lang} lists each expected article once`, listedNotes === expectedArticles[lang].length, `notes=${listedNotes}`);
      check(`${lang} notes expose exactly the source article slugs`, [...articlePaths[lang]].map(slugOf).sort().join(",") === expectedArticles[lang].join(","), [...articlePaths[lang]].join(","));
    }
    const enSlugs = [...articlePaths.en].map(slugOf).sort();
    const ruSlugs = [...articlePaths.ru].map(slugOf).sort();
    check("Both locales use the same article slugs", enSlugs.join(",") === ruSlugs.join(","), `${enSlugs.join(",")} vs ${ruSlugs.join(",")}`);

    const routes = [];
    for (const lang of ["en", "ru"]) {
      for (const home of homePaths[lang]) routes.push({ path: home, lang, kind: "home" });
      routes.push({ path: `/${lang}/cv/`, lang, kind: "cv" });
      for (const slug of expectedArticles[lang]) {
        routes.push({ path: `/${lang}/article/${slug}/`, lang, kind: "article" });
      }
    }
    routes.push({ path: "/404.html", lang: "en", kind: "not-found" });

    const expectedTitles = {
      en: {
        home: "Alex Kutkin — apps and tools",
        cv: "CV — Alex Kutkin",
        "not-found": "Page not found — Alex Kutkin",
      },
      ru: {
        home: "Александр Куткин — приложения и инструменты",
        cv: "Резюме — Александр Куткин",
      },
    };
    const author = { en: "Alex Kutkin", ru: "Александр Куткин" };
    const navLabel = { en: "Home", ru: "Главная" };
    const footerSite = { en: "Personal site", ru: "Личный сайт" };
    const cvExpectations = {
      en: ["Experience", "Lead Developer", "MTS", "December 2022 — May 2024", "Education", "professional retraining in software development, 2015", "Novosibirsk State Technical University", "What I’ve worked with", "JavaScript, TypeScript and React", "C#, .NET and Node.js", "Languages", "English — B2"],
      ru: ["Опыт", "ведущий разработчик", "МТС", "Декабрь 2022 — май 2024", "Образование", "НГТУ — профессиональная переподготовка в области программирования, 2015", "С чем работал", "JavaScript, TypeScript и React", "C#, .NET и Node.js", "Языки", "Английский — B2"],
    };

    for (const route of routes) {
      const label = route.path;
      try {
        const response = await page.goto(absolute(route.path), { waitUntil: "domcontentloaded", timeout: 20000 });
        const status = response?.status() ?? null;
        check(`${label} returns HTTP 200`, status === 200, `HTTP ${status}`);
        if (status !== 200) continue;
        await waitForPageMedia(page);

        const info = await page.evaluate(() => {
          const meta = (selector) => document.querySelector(selector)?.getAttribute("content")?.trim() ?? "";
          return {
            lang: document.documentElement.lang,
            title: document.title.trim(),
            description: meta('meta[name="description"]'),
            appName: meta('meta[name="application-name"]'),
            ogTitle: meta('meta[property="og:title"]'),
            ogDescription: meta('meta[property="og:description"]'),
            ogImage: meta('meta[property="og:image"]'),
            ogImageWidth: meta('meta[property="og:image:width"]'),
            ogImageHeight: meta('meta[property="og:image:height"]'),
            ogUrl: meta('meta[property="og:url"]'),
            ogLocale: meta('meta[property="og:locale"]'),
            rss: document.querySelector('link[rel="alternate"][type="application/rss+xml"]')?.getAttribute("href") ?? "",
            h1s: [...document.querySelectorAll("main h1")].map((heading) => heading.textContent.trim()),
            visibleHeadings: [...document.querySelectorAll("main h1")].filter((heading) => {
              const style = getComputedStyle(heading);
              const box = heading.getBoundingClientRect();
              return style.display !== "none" && style.visibility !== "hidden" && box.width > 0 && box.height > 0;
            }).length,
            navActive: [...document.querySelectorAll(".site-nav__link.is-active")].map((link) => link.textContent.trim()),
            navCurrent: [...document.querySelectorAll(".site-nav [aria-current]")].map((link) => link.textContent.trim()),
            languageLinks: [...document.querySelectorAll("[data-set-locale]")].map((link) => ({
              lang: link.dataset.setLocale,
              href: link.getAttribute("href"),
            })),
            year: document.querySelector("[data-year]")?.textContent?.trim() ?? "",
            footer: document.querySelector(".site-footer")?.innerText?.trim() ?? "",
            images: [...document.images].map((image) => ({
              alt: image.alt,
              naturalWidth: image.naturalWidth,
              currentSrc: image.currentSrc,
            })),
            hasSkipLink: Boolean(document.querySelector('a.skip-link[href="#main"]')) && Boolean(document.querySelector("main#main")),
            mainText: document.querySelector("main")?.textContent ?? "",
            hrefs: [...document.querySelectorAll("a[href]")].map((link) => link.getAttribute("href")),
          };
        });

        check(`${label} declares the ${route.lang} document language`, info.lang === route.lang, info.lang);
        if (route.kind === "not-found") {
          check(`${label} uses the English 404 title`, info.title === expectedTitles.en["not-found"], info.title);
        } else if (route.kind === "article") {
          check(`${label} has an article title with the author name`, info.title.endsWith(`— ${author[route.lang]}`), info.title);
        } else {
          check(`${label} has the expected page title`, info.title === expectedTitles[route.lang][route.kind], info.title);
        }
        check(`${label} has a meta description`, info.description.length > 0, info.description);
        check(`${label} identifies the expected app`, info.appName === expectedAppName, info.appName);
        check(`${label} has exactly one visible primary heading`, info.h1s.length === 1 && info.visibleHeadings === 1 && info.h1s[0].length > 0, JSON.stringify(info.h1s));
        check(`${label} mirrors title and description in Open Graph`, info.ogTitle === info.title && info.ogDescription === info.description, `og:title=${info.ogTitle}; og:description=${info.ogDescription}`);
        check(`${label} uses the shared Open Graph cover`, info.ogImage === `${expectedOrigin}/og.png` && info.ogImageWidth === "1200" && info.ogImageHeight === "630", `${info.ogImage} ${info.ogImageWidth}x${info.ogImageHeight}`);
        check(`${label} publishes its own canonical Open Graph URL`, new URL(info.ogUrl).origin === expectedOrigin && new URL(info.ogUrl).pathname === route.path, info.ogUrl);
        check(`${label} sets the Open Graph locale`, info.ogLocale === (route.lang === "ru" ? "ru_RU" : "en_US"), info.ogLocale);
        const expectedRss = route.kind === "not-found" ? "/en/rss.xml" : `/${route.lang}/rss.xml`;
        check(`${label} links its RSS feed in the head`, info.rss === expectedRss, info.rss);
        check(`${label} sets the footer year`, info.year === currentYear, info.year);
        check(`${label} shows the localized footer label`, info.footer.includes(footerSite[route.kind === "not-found" ? "en" : route.lang]), info.footer);
        check(`${label} has a working skip link`, info.hasSkipLink, `skip=${info.hasSkipLink}`);
        check(`${label} loads every image with alternative text`, info.images.every((image) => image.naturalWidth > 0 && image.alt.trim().length > 0), JSON.stringify(info.images));

        if (route.kind === "not-found") {
          check(`${label} has no language switch`, info.languageLinks.length === 0, JSON.stringify(info.languageLinks));
          check(`${label} offers a link back to the English home page`, info.hrefs.includes("/en/"), "missing /en/");
        } else {
          const otherLang = route.lang === "en" ? "ru" : "en";
          const expectedCounterpart = route.path.replace(/^\/(en|ru)(?=\/|$)/, `/${otherLang}`);
          const counterpart = info.languageLinks.find((link) => link.lang === otherLang);
          check(`${label} switches language without changing the page`, info.languageLinks.length === 2 && Boolean(counterpart) && counterpart.href === expectedCounterpart, JSON.stringify(info.languageLinks));
          const expectedActive = route.kind === "cv" ? (route.lang === "ru" ? "Резюме" : "CV") : navLabel[route.lang];
          check(`${label} marks the current navigation section`, info.navActive.length === 1 && info.navActive[0] === expectedActive, JSON.stringify(info.navActive));
          const expectedCurrent = route.kind === "article" ? [] : [expectedActive];
          check(`${label} exposes the current page to assistive tech`, info.navCurrent.join(",") === expectedCurrent.join(","), JSON.stringify(info.navCurrent));
        }

        if (route.kind === "home" && route.path === `/${route.lang}/`) {
          await checkContactSizing(page, `${route.lang} desktop home`);
          const projects = page.locator(".project-list .project");
          const titles = await projects.locator("h2").allTextContents();
          check(`${label} lists Sidequest first`, titles.join(",") === "Sidequest,PasteHatch,Herdr Tray", titles.join(", "));
          const links = await projects.first().locator("a").evaluateAll((anchors) => anchors.map((a) => a.href));
          check(`${label} links the collection and its repository`, links.join(",") === "https://alexkutkin.com/sidequest/,https://github.com/alexkutkin/sidequest", links.join(", "));
          const [featured, left, right] = await projects.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().toJSON()));
          check(`${label} spans Sidequest across both project columns`, featured && left && right && featured.left === left.left && featured.right === right.right && featured.bottom <= left.top && left.top === right.top && left.right <= right.left, JSON.stringify([featured, left, right]));
          check(`${label} shows the localized project and profile labels`, info.mainText.includes(route.lang === "ru" ? "Личные проекты" : "Personal projects") && info.mainText.includes(route.lang === "ru" ? "Профили" : "Profiles"), info.mainText);
        }
        if (route.kind === "home" && route.path === "/en/") {
          for (const expected of ["https://t.me/alxt", "mailto:hi@alexkutkin.com", "https://github.com/alexkutkin", "https://x.com/alex_kutkin", "https://github.com/alexkutkin/paste-hatch", "https://github.com/alexkutkin/herdr-tray"]) {
            check(`English home links ${expected}`, info.hrefs.includes(expected), expected);
          }
          const snapshot = await page.locator("body").ariaSnapshot();
          fs.writeFileSync(ariaPath, `${snapshot}\n`, "utf8");
          await capture("home-en", page, { fullPage: true });
        }
        if (route.kind === "home" && route.path === "/ru/") {
          await capture("home-ru", page, { fullPage: true });
        }
        if (route.kind === "cv") {
          for (const expected of cvExpectations[route.lang]) {
            check(`${label} shows ${JSON.stringify(expected)}`, info.mainText.includes(expected), expected);
          }
          const contacts = page.locator(".cv-body > p:last-child a");
          const contactStyles = await contacts.evaluateAll((links) => links.map((link) => ({
            href: link.getAttribute("href"),
            decoration: getComputedStyle(link).textDecorationLine,
            color: getComputedStyle(link).color,
            surroundingColor: getComputedStyle(link.parentElement).color,
          })));
          check(`${label} visibly distinguishes every contact link without hover`, contactStyles.length === 3 && contactStyles.every((link) => link.decoration.includes("underline") && link.color !== link.surroundingColor), JSON.stringify(contactStyles));
          check(`${label} keeps the expected contact destinations`, contactStyles.map((link) => link.href).join(",") === "https://t.me/alxt,mailto:hi@alexkutkin.com,https://github.com/alexkutkin", JSON.stringify(contactStyles));
          await contacts.first().focus();
          const contactFocus = await contacts.first().evaluate((link) => ({
            focused: document.activeElement === link,
            outline: getComputedStyle(link).outlineStyle,
          }));
          check(`${label} gives focused contact links a visible outline`, contactFocus.focused && contactFocus.outline !== "none", JSON.stringify(contactFocus));
          await page.keyboard.press("Tab");
          check(`${label} reaches email by keyboard after Telegram`, await contacts.nth(1).evaluate((link) => document.activeElement === link), "Telegram → email");
          await capture(`cv-contacts-${route.lang}`, page.locator(".cv-body > p:last-child"));
          await capture(`cv-${route.lang}`, page, { fullPage: true });
        }
        if (route.kind === "not-found") {
          await capture("not-found", page, { fullPage: true });
        }
        if (route.kind === "article" && slugOf(route.path) === "one-article-many-layouts" && route.lang === "en") {
          check(`${label} renders nested lists`, (await page.locator(".prose ul ul ul").count()) === 1, "missing third-level list");
          check(`${label} renders a quote`, (await page.locator(".prose blockquote").count()) === 1, "missing blockquote");
          check(`${label} renders a wide table`, (await page.locator(".prose table").count()) === 1, "missing table");
          check(`${label} renders headings at two levels`, (await page.locator(".prose h2").count()) >= 2 && (await page.locator(".prose h3").count()) >= 1, "missing heading levels");
          const figure = page.locator(".article-figure img");
          check(`${label} renders the article image with a caption`, (await figure.count()) === 1 && (await page.locator(".article-figure figcaption").innerText()).trim().length > 0, "missing figure or caption");
          const longLink = page.locator('.prose a[href*="a-very-long-path"]');
          const linkFits = await longLink.evaluate((link) => {
            const linkBox = link.getBoundingClientRect();
            const proseBox = link.closest(".prose").getBoundingClientRect();
            return linkBox.right <= proseBox.right + 1;
          });
          check(`${label} wraps the long link inside the column`, linkFits, "link overflows the prose column");
          const snapshot = await page.locator("body").ariaSnapshot();
          fs.writeFileSync(path.join(artifactDir, "aria-article.txt"), `${snapshot}\n`, "utf8");
        }

        for (const href of info.hrefs) {
          if (!href || href.startsWith("#")) continue;
          const url = new URL(href, absolute(route.path));
          if (url.origin !== new URL(baseUrl).origin) continue;
          internalLinks.add(url.pathname);
        }
      } catch (error) {
        check(`${label} can be opened and checked`, false, error.message);
      }
    }

    await page.goto(absolute("/en/cv/"), { waitUntil: "domcontentloaded" });
    await page.locator('[data-set-locale="ru"]').click();
    await page.waitForURL("**/ru/cv/", { timeout: 10000 });
    check("Language switch moves the CV to Russian", new URL(page.url()).pathname === "/ru/cv/" && (await page.locator("main h1").innerText()).trim() === "Александр Куткин", page.url());
    check("Language switch records the explicit choice", (await page.evaluate(() => localStorage.getItem("locale"))) === "ru", "locale storage");
    await page.goto(absolute("/en/article/one-article-many-layouts/"), { waitUntil: "domcontentloaded" });
    await page.locator('[data-set-locale="ru"]').click();
    await page.waitForURL("**/ru/article/one-article-many-layouts/", { timeout: 10000 });
    check("Language switch keeps the article slug", new URL(page.url()).pathname === "/ru/article/one-article-many-layouts/" && (await page.locator("main h1").innerText()).trim() === "Одна статья, много вёрстки", page.url());
    await page.goto(absolute("/"), { waitUntil: "domcontentloaded" });
    await page.waitForURL("**/ru/", { timeout: 10000 });
    check("Root redirect reuses the saved language choice", new URL(page.url()).pathname === "/ru/", page.url());
    report.actions.push({ action: "Switch language on CV and an article, then revisit the root", result: "same page and slug kept; saved choice redirects to /ru/" });

    await page.goto(absolute("/en/"), { waitUntil: "domcontentloaded" });
    await page.evaluate(() => {
      try {
        localStorage.removeItem("theme");
      } catch {}
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    const themeInputs = await page.locator('input[name="theme"]').count();
    check("Theme switch exposes system, light and dark", themeInputs === 3, `inputs=${themeInputs}`);
    const systemState = await page.evaluate(() => ({
      attr: document.documentElement.getAttribute("data-theme"),
      background: getComputedStyle(document.body).backgroundColor,
      scheme: getComputedStyle(document.documentElement).colorScheme,
      selected: document.querySelector('input[name="theme"]:checked')?.value,
    }));
    check("Theme defaults to the system preference", systemState.attr === null && systemState.scheme === "light" && systemState.selected === "system", JSON.stringify(systemState));
    await page.locator('.theme-switch__option:has(input[value="dark"])').click();
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");
    const darkState = await page.evaluate(() => ({
      attr: document.documentElement.getAttribute("data-theme"),
      background: getComputedStyle(document.body).backgroundColor,
      stored: localStorage.getItem("theme"),
      scheme: getComputedStyle(document.documentElement).colorScheme,
      selected: document.querySelector('input[name="theme"]:checked')?.value,
    }));
    check("Explicit dark theme applies and persists", darkState.attr === "dark" && darkState.scheme === "dark" && darkState.background !== systemState.background && darkState.stored === "dark" && darkState.selected === "dark", JSON.stringify(darkState));
    await capture("theme-dark", page, { fullPage: true });
    await page.reload({ waitUntil: "domcontentloaded" });
    const reloadedDark = await page.evaluate(() => ({
      attr: document.documentElement.getAttribute("data-theme"),
      background: getComputedStyle(document.body).backgroundColor,
    }));
    check("Dark theme survives a reload", reloadedDark.attr === "dark" && reloadedDark.background === darkState.background, JSON.stringify(reloadedDark));
    await page.locator('.theme-switch__option:has(input[value="light"])').click();
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "light");
    const lightState = await page.evaluate(() => ({
      attr: document.documentElement.getAttribute("data-theme"),
      background: getComputedStyle(document.body).backgroundColor,
      stored: localStorage.getItem("theme"),
    }));
    check("Explicit light theme applies and persists", lightState.attr === "light" && lightState.background === systemState.background && lightState.stored === "light", JSON.stringify(lightState));
    await page.locator('.theme-switch__option:has(input[value="system"])').click();
    await page.waitForFunction(() => !document.documentElement.hasAttribute("data-theme"));
    check("System theme clears the explicit choice", (await page.evaluate(() => localStorage.getItem("theme"))) === null, "theme storage after system");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction((color) => getComputedStyle(document.body).backgroundColor === color, darkState.background);
    check("System theme follows a dark preference", (await page.evaluate(() => getComputedStyle(document.body).backgroundColor)) === darkState.background, "dark system background matches the explicit dark theme");
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForFunction((color) => getComputedStyle(document.body).backgroundColor === color, systemState.background);
    check("System theme follows a light preference", (await page.evaluate(() => getComputedStyle(document.body).backgroundColor)) === systemState.background, "light system background matches the initial light theme");
    report.actions.push({ action: "Exercise system, dark and light themes", result: "default, persistence, clearing and prefers-color-scheme verified" });

    await page.goto(absolute("/en/"), { waitUntil: "domcontentloaded" });
    await page.keyboard.press("Tab");
    const skipFocus = await page.evaluate(() => ({
      className: document.activeElement?.className ?? "",
      outline: getComputedStyle(document.activeElement).outlineStyle,
    }));
    check("Tab reaches the skip link with a visible focus ring", skipFocus.className.includes("skip-link") && skipFocus.outline !== "none", JSON.stringify(skipFocus));
    let navFocus = null;
    for (let index = 0; index < 12; index += 1) {
      await page.keyboard.press("Tab");
      navFocus = await page.evaluate(() => {
        const active = document.activeElement;
        if (!active || !active.classList.contains("site-nav__link")) return null;
        const style = getComputedStyle(active);
        return { text: active.textContent.trim(), outline: style.outlineStyle, width: style.outlineWidth };
      });
      if (navFocus) break;
    }
    check("Keyboard focus reaches the navigation with a visible outline", Boolean(navFocus) && navFocus.outline !== "none" && navFocus.width !== "0px", JSON.stringify(navFocus));
    await capture("keyboard-focus", page);
    report.actions.push({ action: "Tab through the header", result: skipFocus });

    await page.goto(absolute("/en/article/one-article-many-layouts/"), { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".mermaid-diagram svg", { state: "visible", timeout: 20000 });
    const diagrams = await page.locator(".mermaid-diagram").count();
    const broken = page.locator('pre[data-language="mermaid"]');
    const brokenCount = await broken.count();
    const diagramText = await page.locator(".mermaid-diagram").first().evaluate((node) => node.textContent ?? "");
    check("Mermaid renders the valid diagram", diagrams === 1 && diagramText.includes("Valid?"), `diagrams=${diagrams}`);
    check("Mermaid keeps the broken diagram source visible", brokenCount === 1 && await broken.isVisible() && (await broken.innerText()).includes("flowchart TD"), `broken=${brokenCount}`);
    await capture("mermaid", page.locator(".mermaid-diagram").first());
    await capture("mermaid-error", broken.first());
    const lightDiagramFill = await page.locator(".mermaid-diagram svg .node rect").first().evaluate((node) => getComputedStyle(node).fill);
    const originalDiagram = await page.locator(".mermaid-diagram svg").elementHandle();
    await page.locator('.theme-switch__option:has(input[value="dark"])').click();
    await page.waitForFunction((fill) => {
      const shape = document.querySelector(".mermaid-diagram svg .node rect");
      return shape && getComputedStyle(shape).fill !== fill;
    }, lightDiagramFill, { timeout: 20000 });
    check("Mermaid re-renders with dark diagram colors", await originalDiagram.evaluate((node) => !node.isConnected) && (await page.locator(".mermaid-diagram svg").count()) === 1, "diagram is replaced and its visible node fill changes");
    await page.locator('.theme-switch__option:has(input[value="system"])').click();
    await page.waitForFunction(() => !document.documentElement.hasAttribute("data-theme"));
    await page.waitForFunction((fill) => {
      const shape = document.querySelector(".mermaid-diagram svg .node rect");
      return shape && getComputedStyle(shape).fill === fill;
    }, lightDiagramFill, { timeout: 20000 });
    check("Mermaid restores light diagram colors with the system theme", (await page.locator(".mermaid-diagram svg").count()) === 1, "light diagram fill restored");
    await capture("article-en", page, { fullPage: true });
    report.actions.push({ action: "Render a valid and a broken Mermaid diagram", result: { diagrams, broken: brokenCount } });

    await page.goto(absolute("/ru/article/one-article-many-layouts/"), { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".mermaid-diagram svg", { state: "visible", timeout: 20000 });
    await capture("article-ru", page, { fullPage: true });

    const mobile = await context.newPage();
    await mobile.setViewportSize({ width: 375, height: 812 });
    const overflow = async (target) => target.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    await mobile.goto(absolute("/en/"), { waitUntil: "domcontentloaded" });
    await checkContactSizing(mobile, "English mobile home");
    const mobileHome = await overflow(mobile);
    check("Mobile home has no horizontal page overflow", mobileHome.scrollWidth <= mobileHome.innerWidth + 1 && mobileHome.bodyWidth <= mobileHome.innerWidth + 1, JSON.stringify(mobileHome));
    await capture("mobile-home", mobile, { fullPage: true });
    await mobile.goto(absolute("/en/article/one-article-many-layouts/"), { waitUntil: "domcontentloaded" });
    await mobile.waitForSelector(".mermaid-diagram svg", { state: "visible", timeout: 20000 });
    const mobileArticle = await overflow(mobile);
    check("Mobile article has no horizontal page overflow", mobileArticle.scrollWidth <= mobileArticle.innerWidth + 1 && mobileArticle.bodyWidth <= mobileArticle.innerWidth + 1, JSON.stringify(mobileArticle));
    const blockOverflow = await mobile.evaluate(() => {
      const code = document.querySelector(".prose pre");
      const table = document.querySelector(".prose table");
      const diagram = document.querySelector(".mermaid-diagram");
      const header = document.querySelector(".site-header__utilities");
      return {
        codeScrolls: code ? code.scrollWidth > code.clientWidth + 1 : false,
        tableScrolls: table ? table.scrollWidth > table.clientWidth + 1 : false,
        diagramFits: diagram ? diagram.getBoundingClientRect().right <= window.innerWidth + 1 : false,
        headerFits: header ? header.getBoundingClientRect().right <= window.innerWidth + 1 : false,
      };
    });
    check("Wide code scrolls inside its block on mobile", blockOverflow.codeScrolls, JSON.stringify(blockOverflow));
    check("Wide table scrolls inside its block on mobile", blockOverflow.tableScrolls, JSON.stringify(blockOverflow));
    check("Diagram and header fit the mobile viewport", blockOverflow.diagramFits && blockOverflow.headerFits, JSON.stringify(blockOverflow));
    await capture("mobile-article", mobile, { fullPage: true });
    await mobile.goto(absolute("/en/cv/"), { waitUntil: "domcontentloaded" });
    const mobileCv = await overflow(mobile);
    check("Mobile CV has no horizontal page overflow", mobileCv.scrollWidth <= mobileCv.innerWidth + 1 && mobileCv.bodyWidth <= mobileCv.innerWidth + 1, JSON.stringify(mobileCv));
    await capture("mobile-cv", mobile, { fullPage: true });
    for (const width of [320, 390, 768]) {
      await mobile.setViewportSize({ width, height: 844 });
      for (const lang of ["en", "ru"]) {
        for (const route of [`/${lang}/`, `/${lang}/cv/`, `/${lang}/article/one-article-many-layouts/`]) {
          await mobile.goto(absolute(route), { waitUntil: "domcontentloaded" });
          await mobile.evaluate(() => document.fonts.ready);
          if (route.includes("/article/")) {
            await mobile.waitForSelector(".mermaid-diagram svg", { state: "visible", timeout: 20000 });
          }
          const layout = await overflow(mobile);
          check(`${route} fits a ${width}px viewport`, layout.scrollWidth <= width + 1 && layout.bodyWidth <= width + 1, JSON.stringify(layout));
          if (route === `/${lang}/`) {
            const readingOrder = await mobile.evaluate(() => {
              const notes = document.querySelector(".home-notes");
              const contacts = document.querySelector(".home-contacts");
              return {
                domOrder: Boolean(notes.compareDocumentPosition(contacts) & Node.DOCUMENT_POSITION_FOLLOWING),
                notesBottom: notes.getBoundingClientRect().bottom,
                contactsTop: contacts.getBoundingClientRect().top,
              };
            });
            check(`${route} puts notes before contacts at ${width}px`, readingOrder.domOrder && readingOrder.contactsTop >= readingOrder.notesBottom - 1, JSON.stringify(readingOrder));
            const targets = await mobile.locator(".site-nav__link, .language-switch__link, .theme-control__toggle").evaluateAll((elements) => elements.map((element) => {
              const box = element.getBoundingClientRect();
              return { text: element.getAttribute("aria-label") || element.textContent.trim(), width: box.width, height: box.height };
            }));
            check(`${route} keeps header touch targets at least 44px at ${width}px`, targets.length === 5 && targets.every((target) => target.width >= 44 && target.height >= 44), JSON.stringify(targets));
            if (width === 390) await capture(`mobile-home-${lang}`, mobile, { fullPage: true });
          }
        }
      }
    }
    await mobile.close();
    report.actions.push({ action: "Inspect home, article and CV at 320px, 375px, 390px and 768px in both locales", result: { mobileHome, mobileArticle, mobileCv, blockOverflow } });

    const feedStatuses = {};
    for (const [lang, fullText] of Object.entries({ en: "The first draft of a feature", ru: "Первый черновик функции" })) {
      const feed = await context.request.get(absolute(`/${lang}/rss.xml`));
      const text = await feed.text();
      feedStatuses[lang] = feed.status();
      check(`${lang} RSS responds with XML`, feed.status() === 200 && (feed.headers()["content-type"] ?? "").includes("xml"), `HTTP ${feed.status()} ${feed.headers()["content-type"]}`);
      const items = text.match(/<item>[\s\S]*?<\/item>/g) ?? [];
      const slugs = items.map((item) => {
        const link = item.match(/<link>(.*?)<\/link>/)?.[1];
        return link ? new URL(link).pathname.match(new RegExp(`^/${lang}/article/([^/]+)/$`))?.[1] : undefined;
      }).sort();
      check(`${lang} RSS contains exactly the source articles with full text`, slugs.join(",") === expectedArticles[lang].join(",") && text.includes(`<language>${lang}</language>`) && text.includes(fullText), JSON.stringify(slugs));
    }
    report.actions.push({ action: "Read both RSS feeds", result: feedStatuses });

    let linkFailures = 0;
    for (const pathname of [...internalLinks].sort()) {
      const response = await context.request.get(absolute(pathname), { maxRedirects: 0 });
      if (response.status() !== 200) {
        linkFailures += 1;
        check(`Internal link ${pathname} resolves`, false, `HTTP ${response.status()}`);
      }
    }
    check("Every internal link resolves", linkFailures === 0, `${internalLinks.size} links checked; ${linkFailures} failed`);
    report.actions.push({ action: "Request every internal link", result: { checked: internalLinks.size, failed: linkFailures } });

    const missing = await context.request.get(absolute("/en/no-such-page/"), { maxRedirects: 0 });
    check("Missing routes respond with 404", missing.status() === 404, `HTTP ${missing.status()}`);
    const notFound = await context.request.get(absolute("/404.html"));
    check("The custom 404 page is served", notFound.status() === 200, `HTTP ${notFound.status()}`);
    report.actions.push({ action: "Request a missing route and /404.html", result: { missing: missing.status(), notFound: notFound.status() } });

    report.pages = routes.map((route) => route.path);
    report.linkAudit = { checked: internalLinks.size, failed: linkFailures };
    report.consoleMessages = consoleMessages.slice(0, 50);
    report.pageErrors = pageErrors.slice(0, 50);
    report.actions.push({ action: "Collect console errors", result: { consoleErrors: consoleMessages.length, pageErrors: pageErrors.length } });
    check("Pages raise no unhandled JavaScript errors", pageErrors.length === 0, JSON.stringify(pageErrors));

    const failures = checks.filter((item) => !item.passed);
    report.summary = { checks: checks.length, passed: checks.length - failures.length, failed: failures.length };
    if (failures.length) {
      throw new Error(`${failures.length} site checks failed: ${failures.map((item) => item.name).slice(0, 6).join("; ")}`);
    }
    report.status = "passed";
  } catch (error) {
    report.status = "failed";
    report.error = error.stack ?? error.message;
    try {
      await capture("failure", page, { fullPage: true });
    } catch {}
    throw error;
  } finally {
    await context.tracing.stop({ path: path.join(artifactDir, "trace.zip") }).catch((error) => {
      report.traceError = error.message;
    });
    await context.close().catch(() => {});
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const suite = args.suite ?? "foundation";
  if (!["foundation", "site"].includes(suite)) throw new Error(`Unsupported suite ${JSON.stringify(suite)}; available suites: foundation, site`);
  if (!args["base-url"] || !args["artifact-dir"]) throw new Error("Usage: verify-browser.cjs --base-url=http://host.docker.internal:4321 --artifact-dir=/tmp/run/browser --suite=foundation|site");

  const artifactDir = path.resolve(args["artifact-dir"]);
  fs.mkdirSync(artifactDir, { recursive: true });
  const reportPath = path.join(artifactDir, "report.json");
  const report = {
    suite,
    baseUrl: args["base-url"],
    startedAt: new Date().toISOString(),
    actions: [],
    checks: [],
    screenshots: [],
    status: "running",
  };
  let browser;
  let failure;

  try {
    browser = await chromium.launch({ headless: true });
    if (suite === "site") {
      if (!args["content-manifest"]) throw new Error("The site suite requires --content-manifest from the host article inventory");
      const expectedArticles = JSON.parse(fs.readFileSync(args["content-manifest"], "utf8"));
      await runSite({ browser, baseUrl: args["base-url"], artifactDir, report, expectedArticles });
    } else {
      await runFoundation({ browser, baseUrl: args["base-url"], artifactDir, report });
    }
  } catch (error) {
    failure = error;
    report.status = "failed";
    report.error = report.error ?? error.stack ?? error.message;
  } finally {
    await browser?.close().catch(() => {});
    report.finishedAt = new Date().toISOString();
    writeJson(reportPath, report);
  }

  console.log(JSON.stringify(report, null, 2));
  if (failure) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
});
