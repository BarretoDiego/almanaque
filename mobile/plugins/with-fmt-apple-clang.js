const { withPodfile } = require("expo/config-plugins");

// fmt 11.0.2, pinned by React Native 0.79, fails to compile with Apple Clang 21.
// https://github.com/fmtlib/fmt/issues/4740
module.exports = function withFmtAppleClang(config) {
  return withPodfile(config, (mod) => {
    const marker = "# Agenda: fmt 11.0.2 on Apple Clang 21";
    const anchor = "  post_install do |installer|";
    if (mod.modResults.contents.includes(marker)) return mod;
    if (!mod.modResults.contents.includes(anchor)) {
      throw new Error("Agenda could not find the generated Expo iOS post_install hook.");
    }
    const patch = [
      anchor,
      `    ${marker}`,
      "    fmt_header = installer.sandbox.root + 'fmt/include/fmt/base.h'",
      "    if fmt_header.file?",
      "      original = fmt_header.read",
      "      if original.include?('#define FMT_VERSION 110002')",
      "        patched = original.sub(",
      "          '#elif defined(__apple_build_version__) && __apple_build_version__ < 14000029L',",
      "          '#elif defined(__apple_build_version__) && (__apple_build_version__ < 14000029L || __clang_major__ >= 21)'",
      "        )",
      "        if patched != original",
      "          require 'tempfile'",
      "          Tempfile.create('agenda-fmt-', fmt_header.dirname) do |copy|",
      "            copy.write(patched)",
      "            copy.flush",
      "            File.chmod(fmt_header.stat.mode & 0777, copy.path)",
      "            File.rename(copy.path, fmt_header)",
      "          end",
      "        end",
      "      end",
      "    end",
      "",
    ].join("\n");
    mod.modResults.contents = mod.modResults.contents.replace(anchor, patch);
    return mod;
  });
};
