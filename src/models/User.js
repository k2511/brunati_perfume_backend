const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

const userSchema = new mongoose.Schema({

    name: String,
    email: {
        type: String,
        sparse: true,
        lowercase: true,
        trim: true
    },
    password: String,
    phone: {
        type: String,
        unique: true,
        required: true,
        trim: true
    },
    addresses: [{
        name: String,
        phone: String,
        alternatePhone: String,
        street: String,
        city: String,
        state: String,
        pincode: String
    }],
    isAdmin: {
        type: Boolean,
        default: false
    },
    adminTokenVersion: {
        type: Number,
        default: 1
    },
    adminPasswordChangedAt: Date,
    adminFailedLoginAttempts: {
        type: Number,
        default: 0
    },
    adminLockUntil: Date,
    adminResetOtpHash: String,
    adminResetOtpExpires: Date,
    adminResetOtpAttempts: {
        type: Number,
        default: 0
    },
    adminResetOtpSentAt: Date

}, { timestamps: true });

userSchema.pre("save", async function () {
    if (!this.isModified("password")) {
        return;
    }
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
});

userSchema.methods.matchPassword = async function (enteredPassword) {
    return await bcrypt.compare(enteredPassword, this.password);
};

module.exports = mongoose.model("User", userSchema);