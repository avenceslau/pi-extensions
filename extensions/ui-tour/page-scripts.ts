import type { StoredOrigin } from "./storage-state.ts";

// These run inside the page, so they are plain JavaScript source.

const FIND_VISIBLE = `
  const isVisible = (element) => {
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 && element.checkVisibility({ visibilityProperty: true });
  };
  const find = (selector) => {
    if (!selector.startsWith("text=")) {
      return [...document.querySelectorAll(selector)].filter(isVisible);
    }
    const text = selector.slice(5);
    const matches = [...document.querySelectorAll("body *")].filter(
      (element) => element.textContent.trim() === text && isVisible(element),
    );
    return matches.filter(
      (element) => !matches.some((other) => other !== element && element.contains(other)),
    );
  };`;

export function locateScript(selector: string): string {
  return `(() => {${FIND_VISIBLE}
    const matches = find(${JSON.stringify(selector)});
    if (matches.length === 0) {
      return { count: 0 };
    }
    const { x, y, width, height } = matches[0].getBoundingClientRect();
    return {
      count: matches.length,
      text: matches[0].textContent.trim(),
      box: { x, y, width, height },
    };
  })()`;
}

export function scrollScript(
  selector: string,
  behavior: "instant" | "smooth",
): string {
  return `(() => {${FIND_VISIBLE}
    const [element] = find(${JSON.stringify(selector)});
    const box = element.getBoundingClientRect();
    const isInside =
      box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight && box.right <= innerWidth;
    if (!isInside || ${behavior === "smooth"}) {
      element.scrollIntoView({ block: "center", inline: "nearest", behavior: "${behavior}" });
    }
  })()`;
}

export const SELECT_FIELD_TEXT = `document.activeElement?.select?.()`;

export function chooseOptionScript(
  selector: string,
  optionLabel: string,
): string {
  return `(() => {${FIND_VISIBLE}
    const [element] = find(${JSON.stringify(selector)});
    const option = [...element.options].find(
      ({ value, text }) => [value, text].includes(${JSON.stringify(optionLabel)}),
    );
    if (!option) {
      return false;
    }
    element.value = option.value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`;
}

export const PAGE_IS_PAINTED = `document.fonts.ready.then(
  () => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
  }),
)`;

export function fixedDateScript(now: string): string {
  return `{
    const time = ${Date.parse(now)};
    globalThis.Date = new Proxy(Date, {
      construct: (target, args, newTarget) =>
        Reflect.construct(target, args.length === 0 ? [time] : args, newTarget),
      apply: (target) => new target(time).toString(),
      get: (target, key) => (key === "now" ? () => time : Reflect.get(target, key)),
    });
  }`;
}

export function localStorageScript(
  storageItems: StoredOrigin["localStorage"],
): string {
  return `for (const { name, value } of ${JSON.stringify(storageItems)}) {
    localStorage.setItem(name, value);
  }`;
}
