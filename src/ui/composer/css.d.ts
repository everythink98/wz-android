declare module '*.less';
declare module '*.less?inline' {
  const css: string;
  export default css;
}
