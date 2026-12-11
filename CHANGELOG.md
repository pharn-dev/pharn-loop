# Changelog

All notable changes to pharn-loop are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). Before 1.0, a breaking change bumps the minor version.

## [Unreleased]

### Added

- CLI skeleton: `pharn-loop --version` (`-v`) and `pharn-loop --help` (`-h`) exit 0. No argument,
  an unknown option or any command, also next to one of these flags, exits 2. The error message
  shows control characters in the argument escaped, not as raw terminal codes. No command of the
  loop exists yet.

- Docs: the constitution, the architecture, the feature list, the limits, the threat model and the
  release process describe the design. Nothing is built yet, and every page says so.
