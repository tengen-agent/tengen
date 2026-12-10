{
  lib,
  appimageTools,
  bubblewrap,
  coreutils,
  desktop-file-utils,
  fetchurl,
  nix,
  util-linux,
  writeShellApplication,
  writeShellScript,
}:

let
  storeView = "/.tengen-store";
  sandbox = writeShellApplication {
    name = "tengen-sandbox-store";
    runtimeInputs = [
      bubblewrap
      coreutils
      nix
      util-linux
    ];
    text = builtins.readFile ./sandbox.sh;
  };
in
appimageTools.wrapType2 (finalAttrs: {
  pname = "tengen";
  version = "0.6.38";

  src = fetchurl {
    url = "https://github.com/tengen-agent/tengen/releases/download/v${finalAttrs.version}/Tengen-${finalAttrs.version}.AppImage";
    hash = "sha256-J55CbQhueI6Lc77/BhZ9hn0nf30zWGDW2qGD3uBlqcw=";
  };

  # AppRun uses unshare to detect whether the Chromium sandbox can run.
  extraPkgs = pkgs: [ pkgs.util-linux ];
  extraBwrapArgs = [
    "--dir"
    storeView
  ];
  extraPreBwrapCmds =
    let
      bwrap = writeShellScript "tengen-bwrap" ''
        exec ${util-linux}/bin/unshare --map-current-user --mount --keep-caps \
          ${lib.getExe sandbox} ${finalAttrs.finalPackage.fhsenv} ${storeView} "$@"
      '';
    in
    ''
      # Nix manages updates for this installation.
      unset APPIMAGE
      export TENGEN_LINUX_BWRAP_PATH="''${TENGEN_LINUX_BWRAP_PATH-${bwrap}}"
    '';

  nativeBuildInputs = [ desktop-file-utils ];

  extraInstallCommands = ''
    cp ${finalAttrs.contents}/*.desktop tengen.desktop
    desktop-file-install --dir="$out/share/applications" \
      --set-key=Exec --set-value="$out/bin/tengen %U" \
      --set-key=StartupWMClass --set-value=tengen \
      --remove-key=X-AppImage-Version tengen.desktop
    cp -r ${finalAttrs.contents}/usr/share/icons "$out/share/"
    install -Dm444 -t "$out/share/mime/packages" ${finalAttrs.contents}/usr/share/mime/packages/Tengen.xml
  '';

  meta = {
    description = "Tengen AI agent desktop application";
    homepage = "https://tengen.dev";
    platforms = [ "x86_64-linux" ];
    license = lib.licenses.asl20;
  };
})
