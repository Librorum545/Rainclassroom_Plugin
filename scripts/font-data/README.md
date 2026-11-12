# 字形映射数据

`glyph-map.json` 为 SHA-1 字形轮廓摘要到 Unicode 的静态事实映射，20,975 项。

来源：<https://github.com/MuWinds/yuketangHelperBUU/blob/13131a341546fdca91fbd077274512ba70e1b148/mapping_file.json>

对应字库为 Source Han Sans SC VF。摘要定义为 Python `json.dumps` 编码的 `CONTOUR_END` 和 `GlyphCoordinates` 字符串之 SHA-1；字形名称与字符码位本身不能用于解混淆。程序为独立实现，不复制参考项目解码器代码，也不执行网页返回的代码。

`radical-map.json` 来自 Unicode 17.0.0 的 [CJKRadicals.txt](https://www.unicode.org/Public/17.0.0/ucd/CJKRadicals.txt)，并补充 [NamesList.txt](https://www.unicode.org/Public/17.0.0/ucd/NamesList.txt) 中部首增补区只有一个对应字符的条目。仅包含部首码位到普通汉字码位的数据，用于处理“⻋ / 车”“⻝ / 食”等轮廓相同但 NFKC 不自动等价转换的字符；遵循 [Unicode 数据许可](https://www.unicode.org/license.txt)。

运行 `node scripts/build-font-dictionary.cjs` 将数据嵌入 main.js，随后运行 `node scripts/build-embedded.cjs`。两种安装脚本均无需在线下载字典。字典中映射到部首兼容字符的值，仅在该映射字符上进行 NFKC 规范化；不修改普通题干公式。

未知字形、复合字形或不支持的字体格式一律不猜测，不回退为原混淆字符。
