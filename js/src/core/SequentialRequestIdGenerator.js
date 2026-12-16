class SequentialRequestIdGenerator {
  #current = 0;
  #prefix = "";

  constructor(seed = 0, prefix = "") {
    this.#current = seed;
    this.#prefix = prefix;
  }

  generate() {
    this.#current++;
    return `${this.#prefix}${this.#current}`;
  }
}
module.exports = SequentialRequestIdGenerator;
