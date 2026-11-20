import { App, FuzzySuggestModal, TFile } from "obsidian";

/** 全库搜索：基于 FuzzySuggestModal，对文件名+路径+frontmatter 文本做模糊匹配。 */
export class SearchModal extends FuzzySuggestModal<TFile> {
  constructor(app: App, private prefilled = "") {
    super(app);
    this.setPlaceholder("全库搜索（文件名 / 路径 / 属性）…");
  }

  onOpen(): void {
    super.onOpen();
    if (this.prefilled) {
      this.inputEl.value = this.prefilled;
      this.inputEl.dispatchEvent(new Event("input"));
    }
  }

  getItems(): TFile[] {
    return this.app.vault.getMarkdownFiles();
  }

  getItemText(file: TFile): string {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const fmText = fm ? " " + JSON.stringify(fm) : "";
    return file.basename + " " + file.path + fmText;
  }

  onChooseItem(file: TFile): void {
    void this.app.workspace.openLinkText(file.path, "", false);
  }
}
