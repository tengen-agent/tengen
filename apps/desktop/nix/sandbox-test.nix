{
  esbuild,
  gitMinimal,
  glib,
  hello,
  nodejs,
  runCommand,
  testers,
  tengen,
  writeShellScriptBin,
  writeText,
  zip,
}:

let
  dependencies = builtins.genList (i: builtins.toFile "tengen-test-data-${toString i}" "data") 3000;
  manifest = builtins.toFile "tengen-test-manifest" (
    builtins.concatStringsSep "\n" dependencies + "\n"
  );
  manifestLink = runCommand "tengen-test-manifest-link" { } ''ln -s ${manifest} "$out"'';
  largeTool = writeShellScriptBin "check-tool-data" ''
    manifest=$(readlink ${manifestLink}) || exit 1
    while IFS= read -r file; do
      [[ -r $file ]] || exit 1
    done < "$manifest"
  '';
  linkedTool = runCommand "tengen-test-linked-tool" { } ''
    mkdir -p "$out/bin"
    ln -s ${largeTool}/bin/check-tool-data "$out/bin/check-tool-data"
  '';

  # Electron's Node mode has no app object for the desktop capability probe.
  electron = writeText "electron.mjs" "export const app = { isPackaged: true };";
  runner = runCommand "tengen-sandbox-test.mjs" { nativeBuildInputs = [ esbuild ]; } ''
    cd ${../src/main/sandbox}
    esbuild --bundle --platform=node --format=esm --alias:electron=${electron} \
      --alias:@tengen/runtime-node=${../../../packages/runtime-node/src} \
      --alias:@tengen/action-rpc=${../../../packages/action-rpc/src/endpoint-file.ts} \
      --outfile="$out" <<'JS'
    import { assertSandboxAvailableForMode } from "./capability.ts";
    import { createLinuxBubblewrapCommandOperations, runWithSandboxShellGrant } from "@tengen/runtime-node/sandbox";

    await assertSandboxAvailableForMode("sandbox", async () => "sandbox");
    const shell = createLinuxBubblewrapCommandOperations({
      resolveShell: () => ({ executable: "/bin/bash", args: ["-c"] }),
    });
    const [command, path, ...allowWriteRoots] = process.argv.slice(2);
    const cwd = process.cwd();
    const { exitCode } = await runWithSandboxShellGrant(cwd, { allowReadRoots: [], allowWriteRoots }, () =>
      shell.exec(command, cwd, {
        env: { ...process.env, PATH: path || process.env.PATH },
        onData: chunk => process.stdout.write(chunk),
        timeout: 15,
      })
    );
    process.exitCode = exitCode ?? 1;
    JS
  '';
in
testers.runNixOSTest {
  name = "tengen-agent-sandbox";
  nodes.machine = {
    nix.settings.experimental-features = [ "nix-command" ];
    users.users.alice = {
      isNormalUser = true;
      packages = [ hello ];
    };
    networking.hosts."127.0.0.1" = [ "tengen-sandbox.test" ];
    time.timeZone = "Asia/Singapore";
    environment.etc."tengen-test-host-only".text = "host fixture";
    virtualisation.additionalPaths = [
      linkedTool
      nodejs
    ];
    environment.systemPackages = [
      gitMinimal
      glib.bin
      tengen
      zip
    ];
  };

  testScript = ''
    import shlex

    def as_user(command):
        return "su - alice -c " + shlex.quote(command)

    def sandbox(command, *write_roots, path=""):
        args = shlex.join(["tengen", "${runner}", command, path, *write_roots])
        return as_user(f"cd workspace && ELECTRON_RUN_AS_NODE=1 {args}")

    machine.wait_for_unit("multi-user.target")
    desktop_entry = "desktop-profile/share/applications/tengen.desktop"
    machine.succeed(as_user(
        "nix profile add --offline --profile desktop-profile ${tengen} "
        "&& test -x desktop-profile/bin/tengen "
        f"&& grep -Fx 'StartupWMClass=tengen' {desktop_entry} "
        f"&& grep -Fx 'Icon=Tengen' {desktop_entry} "
        "&& test -r desktop-profile/share/icons/hicolor/256x256/apps/Tengen.png"
    ))
    machine.succeed(as_user(
        "touch package.json && zip -q plugin.tengenpkg package.json "
        "&& gio info -a standard::content-type plugin.tengenpkg | grep -F 'application/vnd.tengen.plugin+zip' "
        "&& gio mime application/vnd.tengen.plugin+zip | grep -F 'tengen.desktop' "
        "&& gio mime x-scheme-handler/tengen | grep -F 'tengen.desktop'"
    ))
    machine.succeed(as_user(
        "mkdir workspace sibling && echo original > sibling/marker "
        "&& nix profile add --offline ${nodejs}"
    ))
    machine.succeed(sandbox("git init -q && echo hello > greeting && git add greeting"))
    assert machine.succeed(as_user("git -C workspace show :greeting")).strip() == "hello"
    profile_tools = "command -v hello npm && hello --version && npm --version"
    assert machine.succeed(sandbox(profile_tools)).strip() == machine.succeed(as_user(profile_tools)).strip()

    machine.succeed(as_user(
        "mkdir 'tool links' "
        "&& ln -s ${linkedTool}/bin/check-tool-data 'tool links/check-tool-data'"
    ))
    machine.succeed(sandbox(
        "check-tool-data && test -r ${tengen}/share/applications/tengen.desktop "
        "&& test ! -e ${tengen}/bin/tengen && test ! -w /nix/store "
        "&& test ! -e /etc/profiles/per-user/alice/bin/hello",
        "${tengen}/share/applications",
        path="/home/alice/tool links:/usr/bin",
    ))
    machine.succeed(sandbox(
        "getent hosts tengen-sandbox.test && test -r /etc/resolv.conf "
        "&& test ! -e /.host-etc/tengen-test-host-only"
    ))
    user_context = "id -un && grep -E '^Cap(Eff|Amb):' /proc/self/status"
    assert machine.succeed(sandbox(user_context)).strip() == machine.succeed(as_user(user_context)).strip()
    system_files = "sha256sum /etc/os-release /etc/localtime /etc/ssl/certs/ca-certificates.crt"
    assert machine.succeed(sandbox(system_files)).strip() == machine.succeed(system_files).strip()

    # The runner is a store path outside the installed tools' closures.
    machine.succeed(sandbox("test ! -e ${runner} && test ! -e ../sibling/marker"))
    write_sibling = "echo changed > ../sibling/marker"
    machine.fail(sandbox(write_sibling))
    machine.succeed(as_user("grep -Fx original sibling/marker"))
    machine.succeed(sandbox(write_sibling, "/home/alice/sibling"))
    machine.succeed(as_user("grep -Fx changed sibling/marker"))
  '';
}
