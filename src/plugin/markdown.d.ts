// The build puts the text of these files into the plugin.
declare module "*.md" {
  const text: string;
  export default text;
}
