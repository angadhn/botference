#!/bin/sh
# Build the optional Metal worker. Needs Apple silicon, macOS 15+, and the Command Line Tools (no Xcode).
# The first build fetches the pinned cohere-metal source from GitHub; after that it is offline.
set -eu
cd "$(dirname "$0")"
swift build -c release
echo "built: $(pwd)/.build/release/cohere-metal-worker"
echo "keep the .build/release folder together: the binary reads its GPU kernels from the bundle beside it"
