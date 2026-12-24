/**
 * Spanish text of a report. Ids, reasons, statuses and metric names are never translated: only the sentences a
 * person reads. Findings are produced in English and translated once, so analyzers stay language-agnostic.
 */
import { RULES, type Rule, ruleId, type Text } from './finding.js';
import type { Finding, MeasureResult } from './types.js';

export type Language = 'es' | 'en';

const BY_ID = new Map((Object.values(RULES) as Rule[]).map((rule) => [ruleId(rule), rule]));

/** Sentences built at run time, as `[pattern, Spanish]`; `$1` keeps the variable part. */
const PHRASES: readonly (readonly [RegExp, string])[] = [
  [/^Add width="(\d+)" height="(\d+)" and check the layout$/, 'Añade width="$1" height="$2" y revisa el diseño'],
  [/^only the first (\d+) files were analysed$/, 'solo se analizaron los primeros $1 archivos'],
  [/^only the first (\d+) findings are listed$/, 'solo se listan los primeros $1 hallazgos'],
  [/^total read budget reached$/, 'se alcanzó el presupuesto total de lectura'],
  [/^(.*): not read \(too large or binary\)$/, '$1: no leído (demasiado grande o binario)'],
  [/^build output: only the first files were measured$/, 'salida de build: solo se midieron los primeros archivos'],
  [
    /^(.*): bundle not measured \(over (\d+) bytes or unreadable\)$/,
    '$1: paquete no medido (más de $2 bytes o ilegible)',
  ],
  [/^(.*): not analysed \(invalid (JSON|YAML)\)$/, '$1: no analizado ($2 no válido)'],
  [
    /^unreferenced files not analysed \(the Project Map is not available\)$/,
    'archivos sin referencias no analizados (el Project Map no está disponible)',
  ],
  [/^no incoming import edge$/, 'ningún import apunta a él'],
  [/^no (\S*\.dockerignore)$/, 'no existe $1'],
  [/^service (.*)$/, 'servicio $1'],
  [/^(\d+) font files, (\d+) in TTF\/OTF\/EOT$/, '$1 archivos de fuentes, $2 en TTF/OTF/EOT'],
  [/^h(\d) followed by h(\d)$/, 'h$1 seguido de h$2'],
  [/^(\d+) KB raw, (\d+) KB gzip$/, '$1 KB sin comprimir, $2 KB gzip'],
  [/^date handling: (.*)$/, 'fechas: $1'],
  [/^HTTP client: (.*)$/, 'cliente HTTP: $1'],
  [/^utilities: (.*)$/, 'utilidades: $1'],
  [/^unique ids: (.*)$/, 'identificadores únicos: $1'],
  [/^validation: (.*)$/, 'validación: $1'],
  [/^state management: (.*)$/, 'gestión de estado: $1'],
  // Measure notes.
  [/^not configured$/, 'no configurada'],
  [
    /^not executed: (.*); a person must run "foker trust" in a terminal$/,
    'no ejecutada: $1; una persona debe ejecutar "foker trust" en un terminal',
  ],
  [/^report must be a path inside the project$/, 'report debe ser una ruta dentro del proyecto'],
  [/^the tool could not be executed \(is it installed\?\)$/, 'no se pudo ejecutar la herramienta (¿está instalada?)'],
  [/^command (\S+) \(exit (.*)\)$/, 'el comando terminó como $1 (salida $2)'],
  [/^the command did not write the report file$/, 'el comando no escribió el archivo de informe'],
  [
    /^report file unreadable, too large or outside the project$/,
    'informe ilegible, demasiado grande o fuera del proyecto',
  ],
  [/^output larger than 8 MiB$/, 'salida de más de 8 MiB'],
  [/^no metric found in the output$/, 'la salida no contiene ninguna métrica'],
  [/^output not parsed: (.*)$/, 'salida no interpretada: $1'],
  [/^a configured metric is missing$/, 'falta una métrica configurada'],
];

export function translate(sentence: string, language: Language): string {
  if (language !== 'es') return sentence;
  for (const [pattern, spanish] of PHRASES) if (pattern.test(sentence)) return sentence.replace(pattern, spanish);
  return sentence;
}

export const pick = (text: Text, language: Language): string => text[language === 'es' ? 1 : 0];

export function localizeFinding(found: Finding, language: Language): Finding {
  const rule = BY_ID.get(found.id);
  if (language !== 'es' || !rule) return found;
  return {
    ...found,
    message: rule.message[1],
    consequence: rule.consequence[1],
    evidence: translate(found.evidence, language),
    // A fix completed with data of the file has its own sentence.
    fix: found.fix === rule.fix[0] ? rule.fix[1] : translate(found.fix, language),
  };
}

export const localizeMeasure = (measure: MeasureResult, language: Language): MeasureResult =>
  measure.note === undefined ? measure : { ...measure, note: translate(measure.note, language) };
