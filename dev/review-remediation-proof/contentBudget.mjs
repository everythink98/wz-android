export const contentSizes = (layout) => (layout.startsWith('compiler-') ? [2048, 16_384] : [512, 4096]);

export const regexWorkLimit = ({ inputChars, fixtureNodes }) =>
  (inputChars + fixtureNodes) * 256 * (1 + Math.ceil(Math.log2(inputChars + 1))) + 10_000;

const counters = [
  'arrayVisits',
  'arrayCopies',
  'domReads',
  'decodedInputChars',
  'rawTextChars',
  'serializedChars',
  'replaceInputChars',
  'sliceOutputChars',
  'regexInputWork'
];

export function contentWorkProblem(sample) {
  if (counters.some((key) => !Number.isSafeInteger(sample[key]) || sample[key] < 0)) return 'invalid work counter';
  const textLimit = sample.inputChars * 64 + 10_000;
  if (sample.arrayVisits + sample.arrayCopies > sample.fixtureNodes * 512 + 10_000) return 'array scans/copies';
  if (sample.domReads > sample.fixtureNodes * 1024 + 10_000) return 'DOM traversal';
  if (sample.decodedInputChars + sample.rawTextChars > textLimit) return 'decoding/text reads';
  if (sample.serializedChars > textLimit) return 'serialization';
  if (sample.replaceInputChars > sample.inputChars * 128 + 10_000) return 'normalization';
  if (sample.sliceOutputChars > textLimit) return 'HTML slicing';
  if (sample.regexInputWork > regexWorkLimit(sample)) return 'regex scans';
}
