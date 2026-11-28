import { themes as prismThemes } from "prism-react-renderer";
import type { Config } from "@docusaurus/types";
import type * as Preset from "@docusaurus/preset-classic";

// Served by the OCR Lab Bun server at /docs/. When deployed as a standalone
// site, run `SITE_BASE_URL=/ bun run build`.
const siteUrl = process.env.SITE_URL ?? "http://127.0.0.1:8790";
const baseUrl = process.env.SITE_BASE_URL ?? "/docs/";

const config: Config = {
  title: "OCR Lab",
  tagline: "CPU-first OCR benchmarking on your own documents.",
  favicon: "img/favicon.svg",
  url: siteUrl,
  baseUrl,
  organizationName: "403access",
  projectName: "nixos",
  onBrokenLinks: "warn",
  markdown: {
    mermaid: false,
    hooks: {
      onBrokenMarkdownLinks: "warn",
    },
  },

  i18n: {
    defaultLocale: "en",
    locales: ["en"],
  },

  presets: [
    [
      "classic",
      {
        docs: {
          sidebarPath: "./sidebars.ts",
          routeBasePath: "/",
          editUrl: "https://github.com/403access/nixos/tree/main/ocr-lab/docs-site/",
        },
        blog: false,
        theme: {
          customCss: "./src/css/custom.css",
        },
      } satisfies Preset.Options,
    ],
  ],

  themeConfig: {
    image: "img/social-card.svg",
    metadata: [
      {
        name: "description",
        content:
          "OCR Lab documentation: CPU-only OCR benchmarking, layered references, quality and quantity metrics, combination strategies, deployment and security.",
      },
      { name: "theme-color", content: "#f4f0e8" },
      { property: "og:type", content: "website" },
    ],
    colorMode: {
      defaultMode: "light",
      disableSwitch: true,
      respectPrefersColorScheme: false,
    },
    navbar: {
      title: "OCR Lab",
      items: [
        { to: "/", label: "Documentation", position: "left" },
        { to: "/guides/quickstart", label: "Quickstart", position: "left" },
        { to: "/benchmarking/methodology", label: "Method", position: "left" },
        { to: "/engines/", label: "Engines", position: "left" },
        { href: `${siteUrl}/app/`, label: "Dashboard", position: "right" },
        { href: `${siteUrl}/`, label: "Marketing", position: "right" },
      ],
    },
    footer: {
      style: "dark",
      links: [
        {
          title: "Documentation",
          items: [
            { label: "Introduction", to: "/" },
            { label: "Quickstart", to: "/guides/quickstart" },
            { label: "Methodology", to: "/benchmarking/methodology" },
            { label: "Engine matrix", to: "/engines/" },
          ],
        },
        {
          title: "Reference",
          items: [
            { label: "HTTP API", to: "/reference/api" },
            { label: "CLI", to: "/reference/cli" },
            { label: "Architecture", to: "/reference/architecture" },
            { label: "Data model", to: "/reference/data-model" },
          ],
        },
        {
          title: "Operations",
          items: [
            { label: "Deployment", to: "/guides/deployment" },
            { label: "Security", to: "/guides/security" },
            { label: "Troubleshooting", to: "/guides/troubleshooting" },
            { label: "Dashboard", href: `${siteUrl}/app/` },
          ],
        },
      ],
      copyright: `OCR Lab · local-first · ${new Date().getFullYear()}`,
    },
    prism: {
      theme: prismThemes.github,
      darkTheme: prismThemes.dracula,
      additionalLanguages: ["bash", "json", "yaml", "nix", "sql", "python"],
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
