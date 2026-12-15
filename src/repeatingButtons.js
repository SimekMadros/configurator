export function bindRepeatingButtons(container, selector, activate) {
  let timer;
  let repeatedButton = null;
  const stop = () => clearTimeout(timer);

  container.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0) return;
    stop();
    repeatedButton = null;
    const button = event.target.closest(selector);
    if (!button || button.disabled) return;

    const repeat = () => {
      if (!button.isConnected || button.disabled || !button.getClientRects().length) return;
      repeatedButton = button;
      if (activate(button, true)) timer = setTimeout(repeat, 70);
    };
    timer = setTimeout(repeat, 350);
  });

  container.addEventListener("pointerout", event => {
    const button = event.target.closest(selector);
    if (button && !button.contains(event.relatedTarget)) stop();
  });
  window.addEventListener("pointerup", stop, true);
  window.addEventListener("pointercancel", stop, true);
  window.addEventListener("blur", stop);

  container.addEventListener("click", event => {
    const button = event.target.closest(selector);
    if (button && !button.disabled && (event.detail === 0 || button !== repeatedButton)) {
      activate(button, false);
    }
  });

  return stop;
}
