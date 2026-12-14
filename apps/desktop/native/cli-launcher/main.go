// Command tengen is the packaged Desktop `tengen` CLI: a small native launcher
// that runs the bundled JavaScript CLI on Electron's embedded Node runtime.
package main

import (
	"encoding/base64"
	"fmt"
	"os"
	"runtime"
)

// 开发态的两个 shim 会被复制到其他目录，不能依赖相邻配置文件或当前 PATH。
// 仅由 go build -ldflags 注入，打包版没有可由调用者指定任意脚本的运行时开关。
var devNode, devEntry string

func main() {
	if devNode != "" || devEntry != "" {
		node, nodeErr := base64.StdEncoding.DecodeString(devNode)
		entry, entryErr := base64.StdEncoding.DecodeString(devEntry)
		if nodeErr != nil || entryErr != nil || len(node) == 0 || len(entry) == 0 {
			fmt.Fprintln(os.Stderr, "tengen: invalid development launcher configuration")
			os.Exit(1)
		}
		os.Exit(run(string(node), append([]string{string(entry)}, os.Args[1:]...), os.Environ()))
	}
	plan, err := resolveLaunchPlan(defaultHost(runtime.GOOS))
	if err != nil {
		fmt.Fprintln(os.Stderr, "tengen:", err)
		os.Exit(1)
	}
	args := append([]string{plan.entry}, os.Args[1:]...)
	os.Exit(run(plan.electron, args, childEnvironment(os.Environ(), plan)))
}
