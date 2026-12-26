module.exports = {
    hooks: {
        beforePacking(pkg) {
            if (pkg.name !== "@agentkit/sdk") return pkg;
            for (const target of Object.values(pkg.exports)) {
                if (typeof target === "object") delete target["agentkit-source"];
            }
            delete pkg.scripts;
            delete pkg.devDependencies;
            return pkg;
        },
    },
};
