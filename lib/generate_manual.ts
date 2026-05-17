import * as fs from 'fs';
import * as path from 'path';

function generateManual(projectPath: string) {
    const auditResultsDir = path.join(projectPath, 'audit-results');
    const commandMapPath = path.join(auditResultsDir, 'command-map.json');
    const manualPath = path.join(auditResultsDir, 'FINAL_API_MANUAL.md');

    if (!fs.existsSync(commandMapPath)) {
        console.error('command-map.json not found!');
        return;
    }

    const commandMap = JSON.parse(fs.readFileSync(commandMapPath, 'utf-8'));
    
    let md = `# API Manual for NodeBB\n\n`;
    md += `## Command Summary\n\n`;
    md += `| Command Name | Method | URL | Description |\n`;
    md += `| --- | --- | --- | --- |\n`;

    // Filter out TRANSLATE and HASOWNPROPERTY as they are probably false positives from translator or object property checks
    const validMethods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'DEL', 'EMIT'];

    for (const [cmdName, details] of Object.entries(commandMap) as [string, any][]) {
        let method = details.method.toUpperCase();
        if (method === 'DEL') method = 'DELETE'; // Normalize

        if (validMethods.includes(method)) {
            let url = details.url || '';
            let desc = details.description || '';
            md += `| \`${cmdName}\` | ${method} | \`${url}\` | ${desc} |\n`;
        }
    }

    md += `\n## Details\n\n`;
    
    for (const [cmdName, details] of Object.entries(commandMap) as [string, any][]) {
        let method = details.method.toUpperCase();
        if (method === 'DEL') method = 'DELETE'; // Normalize

        if (validMethods.includes(method)) {
            md += `### \`${cmdName}\`\n\n`;
            md += `- **Method:** ${method}\n`;
            md += `- **URL:** \`${details.url}\`\n`;
            md += `- **Description:** ${details.description}\n`;
            md += `- **Parameters:** ${JSON.stringify(details.params || [])}\n\n`;
        }
    }

    fs.writeFileSync(manualPath, md, 'utf-8');
    console.log(`Generated FINAL_API_MANUAL.md at ${manualPath}`);
}

const projectPath = process.argv[2] || process.cwd();
generateManual(projectPath);
