/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        // Warm-clinical palette — same as our generated apps' theme
        paper: {
          DEFAULT: "#FCFAF7",
          deep: "#F5F1EB",
          deeper: "#EDE6DA",
          edge: "#E8E2D8",
        },
        ink: {
          DEFAULT: "#1F2421",
          soft: "#4A5350",
          mute: "#7A8482",
          faint: "#B0B7B4",
        },
        accent: {
          DEFAULT: "#5C8770",
          soft: "#7BA889",
          tint: "#E8F0EA",
          deep: "#3F6451",
        },
      },
      fontFamily: {
        sans: ["Inter Tight", "Geist", "-apple-system", "sans-serif"],
        mono: ["JetBrains Mono", "SF Mono", "monospace"],
        display: ["Inter Tight", "Geist", "-apple-system", "sans-serif"],
      },
      borderRadius: {
        sm: "6px",
        DEFAULT: "10px",
        lg: "14px",
        xl: "20px",
      },
      boxShadow: {
        card: "0 1px 2px rgba(31,36,33,0.04), 0 4px 12px rgba(31,36,33,0.05)",
        lift: "0 4px 8px rgba(31,36,33,0.06), 0 12px 32px rgba(31,36,33,0.08)",
      },
    },
  },
  plugins: [],
};
