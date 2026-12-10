{
  description = "pulls.review: review a diff with an agent, in the browser, the terminal or a desktop window";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      # The systems `mygo` packages an app for, minus Intel macOS: nixpkgs dropped it, so that one
      # builds from the npm toolchain. Only the Go backend is built here; the installers
      # themselves still come from `mygo build`.
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      eachSystem = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      devShells = eachSystem (pkgs: {
        default = import ./nix/dev-shell.nix { inherit pkgs; };
      });

      packages = eachSystem (
        pkgs:
        let
          server = import ./nix/desktop.nix { inherit pkgs; };
        in
        {
          pulls-review-server = server;
          default = server;
        }
      );

      formatter = eachSystem (pkgs: pkgs.nixfmt);
    };
}
