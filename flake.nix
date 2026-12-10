{
  description = "Tengen desktop for NixOS";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";

  outputs =
    { nixpkgs, ... }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      tengen = pkgs.callPackage ./apps/desktop/nix/package.nix { };
    in
    {
      packages.${system} = {
        inherit tengen;
        default = tengen;
      };

      checks.${system}.sandbox = pkgs.callPackage ./apps/desktop/nix/sandbox-test.nix { inherit tengen; };
    };
}
