# Rattle Flow Engine

Copyright (c) 2026 ONI Canvas contributors.

The original solver, host, specifications, proofs, tests and documentation are
available under the [MIT License](LICENSE). This includes the original solver
code first developed in ONI Canvas. The canvas application and its game data
are outside this distribution.

## WebAssembly and third-party code

Our build compiles the solver with [Rattle](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56/rattle)
and the independent [rattle-wasm backend](https://github.com/mikamika06/rattle-wasm/tree/eddf482896cb6552ec5566c951a60f856d181f8c).
We change the export table of each generated WebAssembly module to expose
the entry points used by the host, then encode the module in JavaScript.
The compiler executables are not included.

The MIT grant covers our work. It does not replace the terms of upstream
runtime and library code in the generated modules. Retain the MIT text,
this notice and the following files when distributing the bundled code.

- [Apache License, Version 2.0](notices/Apache-2.0.txt)
- [rattle-wasm authors' notice](notices/rattle-wasm.txt)
- [Anthropic PBC's Rattle project notice](notices/rattle-project.txt)
- [Rattle attributions](notices/rattle.txt)
- [Standard library license and attribution texts](notices/rattle-library.txt)

The library file collects notices from the pinned distribution for coverage.
An entry does not imply that the associated component is present in every
module. This project is independent of the toolchain authors.
