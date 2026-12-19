// Mock for ESM-only unified ecosystem packages that Jest cannot transform.
// contentSanitizer.ts imports these directly; the mock provides enough
// API surface for routes/services that transitively import it to load.

function mockProcessor() {
  const plugins = [];
  return {
    use() {
      return this;
    },
    async process() {
      return { toString: () => '', valueOf: () => '' };
    },
  };
}

const unified = () => mockProcessor();
unified.parse = () => ({});

// Each plugin is a function that returns a no-op transformer.
const noopPlugin = () => () => {};

module.exports = { unified };
module.exports.default = unified;
module.exports.remarkParse = noopPlugin;
module.exports.default = noopPlugin; // remark-parse default import
module.exports.remarkGfm = noopPlugin;
module.exports.default = noopPlugin; // remark-gfm default import
module.exports.remarkRehype = noopPlugin;
module.exports.default = noopPlugin; // remark-rehype default import
module.exports.rehypeRaw = noopPlugin;
module.exports.default = noopPlugin; // rehype-raw default import
module.exports.rehypeSanitize = noopPlugin;
module.exports.default = noopPlugin; // rehype-sanitize default import
module.exports.defaultSchema = {};
module.exports.rehypeStringify = noopPlugin;
module.exports.default = noopPlugin; // rehype-stringify default import
module.exports.__esModule = true;
