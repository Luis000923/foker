import type { Json } from './json.js';

/** Anfitriones soportados (FOKER-SPEC §14.2). */
export const HOST_IDS = ['claude-code', 'opencode', 'antigravity', 'codex'] as const;
export type HostId = (typeof HOST_IDS)[number];

/** Idiomas de comunicación con el usuario (`integrations.language`). */
export const LANGUAGES = ['es', 'en'] as const;
export type Language = (typeof LANGUAGES)[number];

/** Archivo de una skill, relativo a su directorio (`SKILL.md`, `references/x.md`…). */
export interface SkillFile {
  path: string;
  content: string | Uint8Array;
}

export interface SkillInput {
  name: string;
  /** `name`: a host that can list a skill without its description does so (ADR-074). Default: with it. */
  listing?: 'name';
  files: SkillFile[];
}

/** Niveles de modelo del Model Router de Autofoker (ADR-043), de menor a mayor coste. */
export const MODEL_TIERS = ['economy', 'standard', 'advanced', 'frontier'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

/** Rol canónico de `roles/` (FOKER-SPEC §12.1). */
export interface Role {
  name: string;
  description: string;
  /** Herramientas MCP de Foker permitidas. */
  fokerTools: string[];
  /** `edit`: puede editar; `read`: solo lectura. */
  native: 'edit' | 'read';
  /** Instrucciones (cuerpo Markdown). */
  body: string;
  /** Nivel mínimo de modelo (Autofoker); ausente en roles que heredan el modelo de la sesión. */
  tier?: ModelTier;
  /** Skills que el rol puede cargar bajo demanda. */
  skills?: string[];
}

/** Datos que `sync` necesita; los reúne la CLI desde @foker/engine. */
export interface SyncInput {
  targets: HostId[];
  skills: SkillInput[];
  roles: Role[];
  /** Política efectiva: rutas protegidas y globs de secretos. */
  protectedPaths: string[];
  secretGlobs: string[];
  /**
   * Modelo por rol y anfitrión, ya resuelto por el Model Router desde `foker/config/models.yaml`.
   * Sin entrada, el adaptador no escribe `model` y el subagente hereda el de la sesión.
   */
  models?: Partial<Record<HostId, Record<string, string>>>;
  /** Effort per role, from the catalogue. Only the Claude Code adapter has a field for it. */
  claudeEffort?: Record<string, string>;
  /**
   * Idioma de comunicación con el usuario. Sin valor no se genera nada relativo al idioma
   * (proyectos anteriores conservan su salida byte a byte).
   */
  language?: Language;
  /** `external`: Foker is not in the project and the hosts start it through `foker/run.mjs` (ADR-066). */
  launcher?: { kind: 'project' } | { kind: 'external'; version: string };
  /** Experimental (ADR-081): the hooks of Claude Code open and submit the task. */
  observer?: boolean;
}

/** Lo que un adaptador quiere que exista en el proyecto. */
export type Desired =
  | { kind: 'file'; path: string; content: string | Uint8Array }
  | { kind: 'block'; path: string; body: string; header?: string; syntax?: 'toml' }
  | {
      kind: 'json';
      path: string;
      /** Valores completos que pertenecen a Foker. */
      set: {
        pointer: string[];
        value: Json;
        /** A default and not a rule: another value that a person chose stays, and is not a conflict. */
        soft?: true;
      }[];
      /** Elementos que Foker añade a listas del usuario. */
      arrays: { pointer: string[]; values: Json[] }[];
    };

/** Adaptador de anfitrión (FOKER-SPEC §14.3). */
export interface HostAdapter {
  id: HostId;
  /** `true` si el proyecto ya parece usar este anfitrión. */
  detect(exists: (path: string) => boolean): boolean;
  plan(input: SyncInput): Desired[];
}
