---
name: wouter Link renders its own anchor
description: Avoid nested <a> (validateDOMNesting) when using wouter Link for nav/footer links
---

# wouter `<Link>` renders its own `<a>`

In this project's wouter version, `<Link href="...">` renders an `<a>` element itself and
passes `className`, `onClick`, `data-testid`, etc. straight through.

**Rule:** Do NOT wrap an `<a>` (or a component that itself renders a link, e.g. `<Logo/>`)
inside `<Link>`. `<Link><a>…</a></Link>` and `<Link><Logo/></Link>` both produce nested
anchors → React `validateDOMNesting(...): <a> cannot appear as a descendant of <a>` warnings.

**How to apply:** For text nav/footer links write `<Link href="/x" className="…" onClick={…}>Label</Link>`.
For a linked logo, render `<Logo/>` bare (it already links to `/`). For button CTAs,
`<Link href="/x"><Button>…</Button></Link>` is fine (`<a><button>` is valid).
