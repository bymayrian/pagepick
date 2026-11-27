import Foundation
let data = FileHandle.standardInput.readDataToEndOfFile()
guard let text = String(data: data, encoding: .utf8),
      let simplified = text.applyingTransform(StringTransform("Traditional-Simplified"), reverse: false) else {
    FileHandle.standardError.write(Data("无法校验中文字形。\n".utf8)); exit(1)
}

if CommandLine.arguments.dropFirst().contains("--list-offenders") {
    var offenders = Set<String>()
    for character in text {
        let original = String(character)
        guard let converted = original.applyingTransform(
            StringTransform("Traditional-Simplified"),
            reverse: false
        ), converted != original else { continue }
        offenders.insert(original)
    }
    guard text == simplified || !offenders.isEmpty else {
        FileHandle.standardError.write(Data("发现无法定位到单字的非简体字形。\n".utf8)); exit(3)
    }
    for offender in offenders.sorted() {
        print(offender)
    }
    exit(0)
}

// 仅校验，绝不把转换后的字符串作为输出或写回文件。
guard text == simplified else {
    FileHandle.standardError.write(Data("模型输出仍含繁体或非规范字形；已保留原文，未自动繁转简。\n".utf8)); exit(2)
}
exit(0)
