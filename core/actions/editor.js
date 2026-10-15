const httpClient = require('../http');
const fs = require('fs');
const { prompt, orgAndAppQuest } = require('../prompt');
const utils = require('../utils');
const foJson = utils.foJson.get();
const { log } = require('../ui');

const { safeSegment } = utils;

class Editor {
    static withInstance = {
        skip: ['createFolder'],
        action: {
            load: false
        }
    };

    static async load(orgAndApp){
        const directoryPath = utils.getPath(safeSegment(orgAndApp.organisation), safeSegment(orgAndApp.appName));
        fs.mkdirSync(directoryPath, { recursive: true });
        httpClient('GET', '/cms/directory', null, orgAndApp)
            .then(res => {
                writeDir(res, directoryPath);
            }, err => log.error(err));
    
        /**
         * 
         * @param {*} dirs 
         * @param {*} path 
         */
        function writeDir(dirs, basePath) {
            for (const file of dirs) {
                const name = safeSegment(file.name);
                if (file.isDir) {
                    const dirPath = `${basePath}/${name}`;
                    if (!fs.existsSync(dirPath)) {
                        log.step(`Creating dir: ${name} ...`);
                        fs.mkdirSync(dirPath);
                    }

                    if (file.children) {
                        writeDir(file.children, dirPath);
                    }
                } else {
                    fs.writeFileSync(`${basePath}/${name}`, '');
                }
            }
        }
    }
    
    static async createFolder(){
        const orgAndApp = await orgAndAppQuest(false, {});
        const answers = await prompt([{
            type: "list",
            name: "parentFolder",
            message: "Select folder",
            choices: ['files', 'functions/controller', 'functions/hook', 'templates', 'schema']
        }, {
            name: "folderName",
            type: "input",
            message: "Please enter folder name"
        }]);

        if (answers.folderName) {
            const folderName = safeSegment(answers.folderName);
            const directoryPath = utils.getPath(safeSegment(orgAndApp.organisation), safeSegment(orgAndApp.appName), answers.parentFolder, folderName);
            fs.mkdirSync(directoryPath, { recursive: true });
        }
    }
}

module.exports = Editor;