export default function mount({ config, signal }) {
  const bar = document.createElement("div");
  bar.className = "wm-progress";
  bar.setAttribute("aria-hidden", "true");
  bar.style.setProperty("--wm-color", config.color);
  bar.style.setProperty("--wm-dark-color", config.darkColor);
  bar.style.setProperty("--wm-height", `${config.height}px`);

  let frame = 0;
  const draw = () => {
    frame = 0;
    const page = document.documentElement;
    const room = page.scrollHeight - window.innerHeight;
    const share = room > 0 ? Math.min(1, Math.max(0, window.scrollY / room)) : 0;
    bar.style.transform = `scaleX(${share})`;
  };
  const update = () => {
    frame ||= requestAnimationFrame(draw);
  };

  window.addEventListener("scroll", update, { passive: true, signal });
  window.addEventListener("resize", update, { signal });
  // Translating the page or opening an answer changes its height.
  const sizes = new ResizeObserver(update);
  sizes.observe(document.body);

  document.body.append(bar);
  draw();
  return () => {
    sizes.disconnect();
    cancelAnimationFrame(frame);
    bar.remove();
  };
}
