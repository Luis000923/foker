/**
 * Programs that `builtin: syntax` starts once for many files. Each reads one path per line and writes
 * `index<TAB>line<TAB>message` for a file that is wrong, or `index<TAB>?` for one it cannot judge. The last line is
 * `done`: without it, nothing was checked. They parse, and never run or resolve what they read.
 */
export const NODE_PROGRAM = String.raw`
const { readFileSync } = require('node:fs');
const { compileFunction } = require('node:vm');
const { stripTypeScriptTypes } = require('node:module');
const JSX = /(^|[=(,:?&>\s])<(>|[A-Za-z][\w.]*(\s[^<>]*)?\/?>)/m;
const TEMPLATE = /\{\{|\{%|<[?%]/;
const unchecked = (index) => console.log(index + '\t?');
readFileSync(0, 'utf8').split('\n').filter(Boolean).forEach((file, index) => {
  const code = readFileSync(file, 'utf8');
  let message;
  let line = '';
  try {
    stripTypeScriptTypes(code, { mode: 'transform' });
    return;
  } catch (error) {
    // Right, but with something that this version of Node does not transform.
    if (error.code !== 'ERR_INVALID_TYPESCRIPT_SYNTAX') return unchecked(index);
    message = error.message;
  }
  if (/\.[cm]?js$/i.test(file)) {
    // Old scripts are right without strict mode. This compiles the text, and nothing calls the result.
    try {
      compileFunction(code.replace(/^#!.*/, ''), [], { filename: 'checked' });
      return;
    } catch (error) {
      const module = /\b(import|export)\b/.test(error.message);
      const bare = code.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, "''");
      // JSX, Flow and server templates are not JavaScript: another program reads them.
      if (error.message === "Unexpected token '<'" || (module && JSX.test(bare)) || TEMPLATE.test(code) || /@flow/.test(code))
        return unchecked(index);
      if (!module) {
        message = error.message;
        line = /^checked:(\d+)/.exec(error.stack)?.[1] ?? '';
      }
    }
  }
  console.log(index + '\t' + line + '\t' + message.replace(/\s+/g, ' '));
});
console.log('done');
`;

export const JAVA_PROGRAM = String.raw`
import com.sun.source.util.JavacTask;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import javax.tools.*;

public class FokerSyntax {
  public static void main(String[] args) throws Exception {
    JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
    PrintStream out = new PrintStream(System.out, true, "UTF-8");
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    StandardJavaFileManager files = compiler.getStandardFileManager(null, null, StandardCharsets.UTF_8);
    int index = 0;
    for (String path = in.readLine(); path != null; path = in.readLine(), index++) {
      DiagnosticCollector<JavaFileObject> found = new DiagnosticCollector<>();
      JavacTask task = (JavacTask) compiler.getTask(
          null, files, found, List.of("-proc:none"), null, files.getJavaFileObjects(new File(path)));
      task.parse();
      for (Diagnostic<? extends JavaFileObject> d : found.getDiagnostics()) {
        if (d.getKind() != Diagnostic.Kind.ERROR) continue;
        String message = d.getMessage(Locale.ROOT).replaceAll("\\s+", " ");
        out.println(index + "\t" + d.getLineNumber() + "\t" + message);
        break;
      }
    }
    out.println("done");
  }
}
`;
