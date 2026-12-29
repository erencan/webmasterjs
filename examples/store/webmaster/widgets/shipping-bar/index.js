const CLOSED = "wm-shipping-bar-closed";

export default function mount({ config, signal }) {
  if (sessionStorage.getItem(CLOSED)) return;

  const bar = document.createElement("div");
  bar.className = "wm-shipping-bar";
  bar.setAttribute("role", "region");
  bar.setAttribute("aria-label", "Announcement");

  const text = document.createElement("span");
  text.textContent = config.text;

  const close = document.createElement("button");
  close.type = "button";
  close.setAttribute("aria-label", "Close");
  close.textContent = "×";
  close.addEventListener(
    "click",
    () => {
      sessionStorage.setItem(CLOSED, "1");
      bar.remove();
    },
    { signal },
  );

  bar.append(text, close);
  document.body.prepend(bar);
  return () => bar.remove();
}
