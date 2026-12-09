import { defineConfig } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// A selector suffix that exempts nodes inside a waitFor / vi.waitFor callback.
const outsideWaitFor = (node) =>
  `:not(:matches(CallExpression[callee.name='waitFor'], CallExpression[callee.object.name='vi'][callee.property.name='waitFor']) ${node})`;

// The global roots that expose `.document` of a window: written `.document` or
// `['document']` on any of them reads the same document object.
const GLOBAL_ROOTS = "^(window|globalThis|self|parent|top|frames)$";

// The `.title` end of a member expression, written `.title` or `['title']`,
// for the given selector path to that member expression.
const titleMemberEnd = (p) =>
  `:matches([${p}.property.name='title'],[${p}.computed=true][${p}.property.value='title'])`;

// The object end of a title member expression: bare `document`, or `document`
// read through a global root (window, globalThis, self, parent, top, frames),
// in dot or bracket form, for the given selector path to the member
// expression's object.
const documentObjectEnd = (p) =>
  `:matches([${p}.name='document'],[${p}.object.name=/${GLOBAL_ROOTS}/][${p}.property.name='document'],[${p}.object.name=/${GLOBAL_ROOTS}/][${p}.computed=true][${p}.property.value='document'])`;

const DOCUMENT_TITLE_MESSAGE =
  "Do not read document.title bare in a test: the title is set by a passive effect and can lag the DOM a test just awaited. Use `await expectDocumentTitle(...)` from tests/unit/helpers/documentTitle.ts, or put the expect inside waitFor.";

const eslintConfig = defineConfig([
  { ignores: [".next/**", "node_modules/**", "dist/**", "coverage/**", "next-env.d.ts"] },
  ...nextVitals,
  ...nextTs,
  {
    // eslint-plugin-react-hooks 7 (via eslint-config-next 16) added the React
    // Compiler rules. Resets of local state on a prop change, portal mount
    // guards and derivable loading decisions were rewritten (render-time
    // adjustment, useSyncExternalStore). The effects still listed here set
    // state synchronously for one of these reasons, and each is kept because
    // the rewrite would change when or whether the state is set:
    // - reading localStorage, the system theme or other browser-only state
    //   after mount (a read during render would mismatch the server HTML),
    // - a reset or a loading/error flag that is bundled with an async load or
    //   a ref/storage side effect in the same effect, so it cannot be split
    //   off without reordering the two,
    // - resetting a form or a section when its key (project, team, task or the
    //   modal opening) changes while the same effect starts the new load.
    // The rule stays a visible warning backlog for these files only and is an
    // error everywhere else, so new code cannot add the pattern unnoticed.
    files: [
      "src/app/dev/ui/page.tsx",
      "src/app/home/page.tsx",
      "src/app/projects/*/_components/ProjectHubLayout.tsx",
      "src/app/projects/*/board/page.tsx",
      "src/app/projects/*/members/page.tsx",
      "src/app/projects/page.tsx",
      "src/app/projects/workflow/page.tsx",
      "src/app/settings/team/page.tsx",
      "src/components/ConnectAgentModal.tsx",
      "src/components/TaskArtifactsSection.tsx",
      "src/components/ThemePreferenceField.tsx",
      "src/components/tasks/NewTaskFlow.tsx",
      "src/lib/teamList.tsx",
    ],
    rules: {
      "react-hooks/set-state-in-effect": "warn",
    },
  },
  {
    // react-hooks/purity flags Date.now() inside useMemo. These three memos
    // read the clock only when their own inputs change (the done list, the
    // filters), not on every render. Moving the timestamp into the fetch state
    // instead would shift the done-task hide window on recomputes that are not
    // polls (a filter or visibility change), so the memos keep reading the
    // clock. A warning for these two files only, an error everywhere else.
    files: ["src/app/home/page.tsx", "src/app/projects/*/board/page.tsx"],
    rules: {
      "react-hooks/purity": "warn",
    },
  },
  {
    // Quiet Precision convention: geometry must live in CSS classes, not inline
    // style props. Per-line eslint-disable is required for the documented
    // dynamic-value exceptions in ui/ (computed positions, size props, etc.).
    // This rule is WARN-only; existing pages have many violations that will be
    // resolved progressively in the surface PRs.
    files: ["src/**/*.tsx", "src/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "warn",
        {
          selector: "JSXAttribute[name.name='style']",
          message:
            "Avoid inline style props; geometry belongs in CSS classes (Quiet Precision convention). For truly dynamic values add a /* dynamic: <reason> */ comment and eslint-disable-next-line on the line above.",
        },
      ],
    },
  },
  {
    // Single markdown entry point: every markdown string renders through
    // components/Markdown.tsx, which adds remark-gfm and the rehype-sanitize
    // schema. A direct react-markdown import skips both, so it is refused
    // outside the wrapper itself (tests/unit/eslintMarkdownImportGuard.test.ts).
    // Static import and export-from forms are caught here, subpaths included.
    // Left to the test's text scan of src: dynamic import(), require() and
    // `typeof import(...)`, which this rule does not see.
    files: ["src/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
    ignores: ["src/components/Markdown.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "react-markdown",
              message:
                "Render markdown through components/Markdown.tsx (GFM and sanitize)",
            },
          ],
          patterns: [
            {
              group: ["react-markdown/*"],
              message:
                "Render markdown through components/Markdown.tsx (GFM and sanitize)",
            },
          ],
        },
      ],
    },
  },
  {
    // Tests: a tab title is written by a passive effect, so a bare
    // `expect(document.title)` read right after an await for other DOM races
    // that effect under load. It belongs in a waitFor callback, via
    // expectDocumentTitle (tests/unit/helpers/documentTitle.ts). A mock call
    // made from a promise-driven update has the same lag: reading
    // `mock.calls` right after render (or after a waitFor on something else)
    // can run before the call happened, so every call-list read belongs in a
    // waitFor callback, or in waitForCall
    // (tests/unit/helpers/waitForCall.ts).
    files: ["tests/**/*.ts", "tests/**/*.tsx"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          // expect(document.title), expect(document['title']) and the same
          // read through window / globalThis / self / parent / top / frames,
          // in dot or bracket form, with optional chaining: the argument may be
          // a member expression or a ChainExpression wrapping one (so
          // expect(window?.document.title) and expect(document?.title) match),
          // and the object may itself be an optional member.
          selector: `CallExpression[callee.name='expect']:matches([arguments.0.type='MemberExpression']${titleMemberEnd("arguments.0")}${documentObjectEnd("arguments.0.object")},[arguments.0.type='ChainExpression'][arguments.0.expression.type='MemberExpression']${titleMemberEnd("arguments.0.expression")}${documentObjectEnd("arguments.0.expression.object")})${outsideWaitFor("CallExpression")}`,
          message: DOCUMENT_TITLE_MESSAGE,
        },
        {
          // const { title } = document / window.document / globalThis.document
          // / self.document, in dot or bracket form or with optional chaining
          // (window?.document): the destructure init is a document object end.
          selector: `VariableDeclarator[id.type='ObjectPattern']:has(Property[key.name='title']):matches([init.name='document'],[init.object.name=/${GLOBAL_ROOTS}/][init.property.name='document'],[init.object.name=/${GLOBAL_ROOTS}/][init.computed=true][init.property.value='document'],[init.type='ChainExpression'][init.expression.type='MemberExpression']${documentObjectEnd("init.expression")})${outsideWaitFor("VariableDeclarator")}`,
          message: DOCUMENT_TITLE_MESSAGE,
        },
        {
          // const t = document.title (or the bracket form, or through a
          // global root, or with optional chaining: the init may be a member
          // expression or a ChainExpression wrapping one, so
          // const t = document?.title matches): the alias carries the same
          // lagging read, so the read itself is refused, not the later expect(t).
          selector: `VariableDeclarator:matches([init.type='MemberExpression']${titleMemberEnd("init")}${documentObjectEnd("init.object")},[init.type='ChainExpression'][init.expression.type='MemberExpression']${titleMemberEnd("init.expression")}${documentObjectEnd("init.expression.object")})${outsideWaitFor("VariableDeclarator")}`,
          message: DOCUMENT_TITLE_MESSAGE,
        },
        {
          // const { document: { title } } = window / globalThis / self /
          // parent / top / frames
          selector: `VariableDeclarator[id.type='ObjectPattern']:has(Property[key.name='document'] Property[key.name='title']):matches([init.name=/${GLOBAL_ROOTS}/])${outsideWaitFor("VariableDeclarator")}`,
          message: DOCUMENT_TITLE_MESSAGE,
        },
        {
          // const d = document / window.document / parent['document'] (dot,
          // bracket or optional chaining: the init may be a ChainExpression
          // wrapping the root member): every plain identifier alias of the
          // document object is refused, whatever it is used for, because the
          // rule cannot follow a later d.title read; alias the property you
          // need instead, or read inside waitFor. A member of a non-root object (const d = task.document) is
          // not a document alias and stays allowed.
          selector: `VariableDeclarator[id.type='Identifier']:matches([init.name='document'],[init.type='MemberExpression']${documentObjectEnd("init")},[init.type='ChainExpression'][init.expression.type='MemberExpression']${documentObjectEnd("init.expression")})${outsideWaitFor("VariableDeclarator")}`,
          message: DOCUMENT_TITLE_MESSAGE,
        },
        {
          selector:
            "MemberExpression[property.name='calls'][object.type='MemberExpression'][object.property.name='mock']:not(:matches(CallExpression[callee.name='waitFor'], CallExpression[callee.object.name='vi'][callee.property.name='waitFor']) MemberExpression)",
          message:
            "Do not read mock.calls outside waitFor: a mock called from a promise-driven update can record the call after the await a test just made. Use `await waitForCall(mock)` from tests/unit/helpers/waitForCall.ts, or read mock.calls inside a waitFor callback.",
        },
      ],
    },
  },
  {
    // The waitForCall helper is the one sanctioned reader of mock.calls
    // outside a waitFor callback: it is what does the waiting.
    files: ["tests/unit/helpers/waitForCall.ts"],
    rules: {
      "no-restricted-syntax": "off",
    },
  },
]);

export default eslintConfig;
