// swift-tools-version: 6.0
// Optional second engine for the Cohere broker: speaks the same one-JSON-object-per-line protocol as
// ../cohere_worker.py, on the unofficial third-party cohere-metal port, PINNED to one commit.
// Build with ./build.sh (Command Line Tools are enough). See docs/council-cohere-dictation.md.
import PackageDescription

let package = Package(
    name: "cohere-metal-worker",
    platforms: [.macOS("15.0")],
    dependencies: [
        .package(url: "https://github.com/BradleyFarquharson/cohere-metal",
                 revision: "6a63cfa0d53b4153ec0430e861e3fc058f007e48"),
    ],
    targets: [
        .executableTarget(
            name: "cohere-metal-worker",
            dependencies: [.product(name: "CohereMetal", package: "cohere-metal")]
        ),
    ],
    swiftLanguageModes: [.v5]
)
