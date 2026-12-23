/** Paths whose findings say nothing about the delivered product. They are still read (imports, references). */
const NOISE =
  /(^|\/)(tests?|__tests__|e2e|fixtures?|__fixtures__|__mocks__|bench|benchmarks?|docs?|generated|__generated__|vendor|vendors|third[_-]party|bower_components)\/|(^|\/)foker\/|\.(test|spec)\.[a-z]+$|\.min\.[a-z]+$/i;

export const isNoise = (path: string): boolean => NOISE.test(path);

/** Header a code generator leaves in its output. */
export const isGenerated = (text: string): boolean => /@generated|\bDO NOT EDIT\b/.test(text.slice(0, 500));
