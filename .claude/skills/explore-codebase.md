---
name: Explore Codebase
description: Navigate and understand codebase structure using the graphify knowledge graph
---

## Explore Codebase

Use the graphify knowledge graph (`graphify-out/graph.json`) to explore and understand the codebase.

### Steps

1. Read `graphify-out/GRAPH_REPORT.md` for overall structure, god nodes and communities (only for broad architecture review).
2. Run `graphify query "<question>"` to get a scoped subgraph for a codebase question.
3. Run `graphify explain "<concept>"` to see one node and its neighbors.
4. Run `graphify path "<A>" "<B>"` to trace how two things connect.
5. If the answer sits under a Markdown heading, run `graphify section "<heading>"` instead of opening the file.

### Tips

- Start with `query`, then narrow with `explain` or `path`.
- Read raw source files only for lines the graph has already located.
- After code changes, run `graphify update .` to rebuild the graph (AST-only, no API cost).
