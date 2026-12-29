- 此仓库用于部署 VoiceOfML 网页备用版：https://vomebook.github.io/search/
- 电报地址：https://t.me/vomebook
- 问题反馈：https://github.com/vomebook/search/issues
- 在线阅读：https://voiceofml-search.hf.space/
- 备用站：https://vomebook.github.io/search/

### 本地开发流程

克隆仓库并安装检查依赖：

```bash
git clone https://github.com/vomebook/search
cd search
npm ci --ignore-scripts --no-audit --no-fund
```

修改 `static/` 或测试后运行静态检查：

```bash
npm run check:static
```

页面位于 `static/`，推送至 `main` 后由 GitHub Actions 自动部署。

### 资料来源

| 仓库 | 链接 |
|------|------|
| 马列之声ebook | https://huggingface.co/datasets/VoiceOfML/VOMEBOOK/tree/main |
| 封禁的苏联资料 | https://huggingface.co/datasets/VoiceOfML/SovMaterials/tree/main |
| 毛主义图书馆 | https://huggingface.co/datasets/VoiceOfML/MLMRL-Library/tree/main |
| 导师著作 | https://huggingface.co/datasets/VoiceOfML/Teachers/tree/main |
| 日共资料 | https://huggingface.co/datasets/VoiceOfML/Japanese-Materials/tree/main |
| 文化大革命遗留教材 | https://huggingface.co/datasets/VoiceOfML/GPCREducation/tree/main |
| 书纳百川 | https://huggingface.co/datasets/VoiceOfML/Omnibus/tree/main |
| 推荐书单 | https://huggingface.co/datasets/VoiceOfML/A-Historical-Learning-Data/tree/main |
| 朝鲜语资料 | https://huggingface.co/datasets/VoiceOfML/Korea-Materials/tree/main |
| 毛主义书库 | https://huggingface.co/datasets/VoiceOfML/MLMRL-Hub/tree/main |
| OCR数据 | https://huggingface.co/datasets/VoiceOfML/RevOCR/tree/main |
| 中马库备份 | https://huggingface.co/datasets/VoiceOfML/Marxists-Library/tree/main |
| 扫描件小集 | https://huggingface.co/datasets/VoiceOfML/Scan-m/tree/main |
| 毛泽东博览备份 | https://huggingface.co/datasets/VoiceOfML/MZDBL-Library/tree/main |
| 马列之声媒体库 | https://huggingface.co/datasets/VoiceOfML/VOMEDIA/tree/main |
| 马列之声故纸堆 | https://huggingface.co/datasets/VoiceOfML/VOMPAPER/tree/main |
| 中国当代政治运动史数据库 | https://huggingface.co/datasets/VoiceOfML/CCRD/tree/main |
| 解放军报 | https://huggingface.co/datasets/VoiceOfML/JiefangjunBao/tree/main |
| 人民日报 | https://huggingface.co/datasets/VoiceOfML/RenminRibao/tree/main |
| 参考消息 | https://huggingface.co/datasets/VoiceOfML/CankaoXiaoxi/tree/main |
| 文汇报 | https://huggingface.co/datasets/VoiceOfML/WenhuiBao/tree/main |
| 中央日报 | https://huggingface.co/datasets/VoiceOfML/ZhongyangRibao/tree/main |
| 新民晚报 | https://huggingface.co/datasets/VoiceOfML/XinminWanbao/tree/main |
| 大公报 | https://huggingface.co/datasets/VoiceOfML/DagongBao/tree/main |
| 工商日报 | https://huggingface.co/datasets/VoiceOfML/GongshangRibao/tree/main |
| 工商晚报 | https://huggingface.co/datasets/VoiceOfML/GongshangWanbao/tree/main |
| 华侨日报 | https://huggingface.co/datasets/VoiceOfML/HuaqiaoRibao/tree/main |
| 杭州日报 | https://huggingface.co/datasets/VoiceOfML/HangzhouRibao/tree/main |

### 友情链接

[Prolet资料库](https://github.com/ProletRevDicta/Prolet)  [和谐历史档案馆网页仓库](https://github.com/banned-historical-archives/banned-historical-archives.github.io)  [和谐历史档案馆数据仓库](https://huggingface.co/datasets/banned-historical-archives/banned-historical-archives)
