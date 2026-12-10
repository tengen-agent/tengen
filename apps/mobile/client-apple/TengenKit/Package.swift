// swift-tools-version: 6.2
import PackageDescription

let isolation: [SwiftSetting] = [.defaultIsolation(MainActor.self)]

let package = Package(
	name: "TengenKit",
	defaultLocalization: "en",
	platforms: [.iOS(.v26), .macOS(.v26)],
	products: [
		.library(name: "TengenKit", targets: ["TengenKit"]),
	],
	targets: [
		.target(name: "TengenKit", resources: [.process("Resources")], swiftSettings: isolation, linkerSettings: [.linkedLibrary("sqlite3")]),
		.testTarget(name: "TengenKitTests", dependencies: ["TengenKit"], swiftSettings: isolation),
	]
)
