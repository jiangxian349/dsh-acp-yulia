# DSH ACP native runtime

This directory contains a platform-specific Node-API binary in native builds.
To rebuild from a source checkout, run `npm run build:rust` in the repository root.
No binary is required to run the compatibility engine. Use `DSH_YULIA_ENGINE=rust`
to require Rust, or `DSH_YULIA_ENGINE=js` to select the JS implementation.
