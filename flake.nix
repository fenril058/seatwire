{
  description = "seatwire: state-separated local agent messaging";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  inputs.home-manager = {
    url = "github:nix-community/home-manager";
    inputs.nixpkgs.follows = "nixpkgs";
  };
  outputs = { self, nixpkgs, home-manager }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      each = nixpkgs.lib.genAttrs systems;
    in {
      packages = each (system: let pkgs = nixpkgs.legacyPackages.${system}; in {
        default = pkgs.stdenvNoCC.mkDerivation {
          pname = "seatwire"; version = "0.1.0"; src = ./.;
          nativeBuildInputs = [ pkgs.makeWrapper pkgs.nodejs_26 pkgs.tmux pkgs.git ];
          doCheck = true;
          checkPhase = "node --test tests/*.test.mjs";
          installPhase = ''
            mkdir -p $out/lib/seatwire $out/bin $out/share/seatwire/vendor/agmsg
            cp -r src vendor $out/lib/seatwire/
            cp -r skills docs $out/share/seatwire/
            cp README.md ARCHITECTURE.md THIRD_PARTY.md LICENSE $out/share/seatwire/
            cp vendor/agmsg/LICENSE $out/share/seatwire/vendor/agmsg/
            makeWrapper ${pkgs.nodejs_26}/bin/node $out/bin/seatwire \
              --add-flags $out/lib/seatwire/src/cli.mjs \
              --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.tmux pkgs.git ]}
          '';
          meta.mainProgram = "seatwire";
        };
      });
      homeManagerModules.default = import ./nix/home-manager.nix self;
      checks = each (system: let
        hm = extra: (home-manager.lib.homeManagerConfiguration {
          pkgs = nixpkgs.legacyPackages.${system};
          modules = [ self.homeManagerModules.default {
            home.username = "seatwire-test";
            home.homeDirectory = "/tmp/seatwire-hm-test";
            home.stateVersion = "26.05";
            programs.seatwire.enable = true;
          } extra ];
        }).activationPackage;
      in {
        package = self.packages.${system}.default;
        node24 = self.packages.${system}.default.overrideAttrs (_: {
          nativeBuildInputs = with nixpkgs.legacyPackages.${system}; [ makeWrapper nodejs_24 tmux git ];
          # Compatibility check only; package.json still accepts Node.js 24.
        });
        home-manager = hm { };
        home-manager-codex-hooks = hm { programs.seatwire.codexHooksFile = true; };
        home-manager-claude-plugin = hm { programs.seatwire.claudePlugin = true; };
      });
      devShells = each (system: { default = nixpkgs.legacyPackages.${system}.mkShell { packages = [ nixpkgs.legacyPackages.${system}.nodejs_26 ]; }; });
    };
}
