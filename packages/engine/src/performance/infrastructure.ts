import { posix } from 'node:path';
import { parse } from 'yaml';
import type { Collection } from './files.js';
import { finding, RULES } from './finding.js';
import type { Finding } from './types.js';

export const DOCKERFILE = /(^|\/)(Dockerfile(\.[\w.-]+)?|[\w.-]+\.Dockerfile)$/;
const COMPOSE = /(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/;
const INSTALL = /\b(npm\s+(ci|install)|pnpm\s+(i|install)|yarn(\s+install)?(\s|$)|pip\s+install|bundle\s+install)/;

interface Line {
  text: string;
  line: number;
}

/** Instructions of a Dockerfile with continuations joined. */
function instructions(source: string): Line[] {
  const out: Line[] = [];
  let open = false;
  source.split('\n').forEach((raw, i) => {
    const text = raw.trim();
    if (!text || text.startsWith('#')) return;
    const body = text.replace(/\\$/, '');
    const last = out[out.length - 1];
    if (open && last) last.text += ` ${body}`;
    else out.push({ text: body, line: i + 1 });
    open = text.endsWith('\\');
  });
  return out;
}

export async function analyzeInfrastructure(c: Collection): Promise<Finding[]> {
  const findings: Finding[] = [];
  const paths = new Set(c.files.map((f) => f.path));
  for (const file of c.files) {
    if (DOCKERFILE.test(file.path)) {
      const text = await c.read(file.path);
      if (text === null) continue;
      const lines = instructions(text);
      const froms = lines.filter((l) => /^FROM\s/i.test(l.text));
      const first = froms[0];
      if (!first) continue;
      const dir = posix.dirname(file.path);
      const ignore = dir === '.' ? '.dockerignore' : `${dir}/.dockerignore`;
      if (!paths.has(ignore) && !paths.has('.dockerignore') && !paths.has(`${file.path}.dockerignore`))
        findings.push(finding(RULES.noDockerignore, { path: file.path, evidence: `no ${ignore}` }));
      const builds = lines.some((l) => /^RUN\s/i.test(l.text) && /\b(build|compile|tsc)\b/.test(l.text));
      if (froms.length === 1 && builds)
        findings.push(finding(RULES.singleStage, { path: file.path, line: first.line, evidence: first.text }));
      const stages = new Set(froms.map((f) => /\sAS\s+(\S+)/i.exec(f.text)?.[1]).filter(Boolean));
      for (const from of froms) {
        const image = from.text.replace(/^FROM\s+(--\S+\s+)*/i, '').split(/\s/)[0] ?? '';
        if (stages.has(image) || image === 'scratch' || image.includes('$')) continue;
        if (
          !/slim|alpine|distroless|chiseled/.test(image) &&
          /^(node|python|ruby|golang|openjdk|php|debian|ubuntu)\b/.test(image)
        )
          findings.push(finding(RULES.fatBase, { path: file.path, line: from.line, evidence: image }));
      }
      const final = lines.slice(lines.lastIndexOf(froms[froms.length - 1] as Line));
      const install = final.find(
        (l) =>
          /^RUN\s/i.test(l.text) &&
          /\b(npm\s+(ci|install)|pnpm\s+(i|install)|yarn\s+install)\b/.test(l.text) &&
          !/--(prod\b|production|omit=dev|only=prod)/.test(l.text),
      );
      if (install && !final.some((l) => /NODE_ENV[= ]production|\bprune\b.*--(prod|omit=dev)/.test(l.text)))
        findings.push(finding(RULES.devDeps, { path: file.path, line: install.line, evidence: install.text }));
      let copiedAll: Line | undefined;
      for (const l of lines) {
        if (/^FROM\s/i.test(l.text)) copiedAll = undefined;
        else if (/^(COPY|ADD)\s+(?!--from)(--\S+\s+)*\.\/?\s/i.test(l.text)) copiedAll ??= l;
        else if (copiedAll && /^RUN\s/i.test(l.text) && INSTALL.test(l.text)) {
          findings.push(finding(RULES.copyOrder, { path: file.path, line: copiedAll.line, evidence: copiedAll.text }));
          break;
        }
      }
    } else if (COMPOSE.test(file.path)) {
      const text = await c.read(file.path);
      if (text === null) continue;
      let document: unknown;
      try {
        document = parse(text, { maxAliasCount: 20 });
      } catch {
        c.unread.add(file.path);
        c.truncated.push(`${file.path}: not analysed (invalid YAML)`);
        continue;
      }
      const services = (document as { services?: unknown } | null)?.services;
      if (!services || typeof services !== 'object') continue;
      for (const [name, service] of Object.entries(services as Record<string, unknown>).slice(0, 100)) {
        const s = (service ?? {}) as {
          mem_limit?: unknown;
          cpus?: unknown;
          deploy?: { resources?: { limits?: unknown } };
        };
        if (s.mem_limit === undefined && s.cpus === undefined && !s.deploy?.resources?.limits)
          findings.push(finding(RULES.noLimits, { path: file.path, evidence: `service ${name}` }));
      }
    }
  }
  return findings;
}
