/** In-memory fixture for callers exercising the desktop port on any platform. */
export class FakeDesktopAdapter {
  #checked;
  #calls = [];

  constructor(checked = false) {
    if (typeof checked !== 'boolean') throw new TypeError('Expected checkbox state');
    this.#checked = checked;
  }
  get checked() { return this.#checked; }
  get calls() { return [...this.#calls]; }

  perform(action) {
    if (action !== 'inspect' && action !== 'probeToggle') throw new Error('Unknown fixture action');
    this.#calls.push(action);
    const before = this.#checked;
    if (action === 'inspect') return { before, after: this.#checked };
    this.#checked = !this.#checked;
    const changed = this.#checked;
    this.#checked = before;
    return { before, changed, after: this.#checked };
  }
}
